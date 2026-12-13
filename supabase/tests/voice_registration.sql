-- Disposable database only. No HTTP, real credentials or project fixtures.
begin;
insert into auth.users(id) values
  ('10000000-0000-4000-8000-000000000001'),
  ('10000000-0000-4000-8000-000000000002'),
  ('10000000-0000-4000-8000-000000000003');

insert into public.user_data(user_id,data,write_id,previous)
select id, '{"version":5,"items":[],"shopping":[],"icons":{},"templates":[]}', gen_random_uuid(),
  '{"version":4,"items":[],"shopping":[],"templates":[]}'
from auth.users where id in ('10000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000002');
insert into public.user_data(user_id,data,write_id) values
  ('10000000-0000-4000-8000-000000000003','{"version":4,"items":[],"shopping":[],"templates":[]}',gen_random_uuid());
insert into public.reminder_subscriptions(id,user_id,endpoint,p256dh,auth,weekdays,reminder_hour,enabled)
select gen_random_uuid(), case when n=3 then '10000000-0000-4000-8000-000000000002'::uuid
                                else '10000000-0000-4000-8000-000000000001'::uuid end,
       'https://fixture.invalid/'||n,'dummy','dummy',array[1],19,n<>2 from generate_series(1,3) n;

create function pg_temp.google(n integer, provider text default 'google')
returns void language plpgsql as $$
declare uid text := '10000000-0000-4000-8000-00000000000'||n;
begin
  perform set_config('request.jwt.claim.sub',uid,true);
  perform set_config('request.jwt.claims',jsonb_build_object('sub',uid,'app_metadata',
        jsonb_build_object('provider',provider))::text,true);
  perform set_config('request.headers',jsonb_build_object('x-tabedoki-edge-proof',repeat('f',64))::text,true);
end $$;

create function pg_temp.machine(token text default null, nonce text default null)
returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub','',true);
  perform set_config('request.jwt.claims','{}',true);
  perform set_config('request.headers',jsonb_build_object('x-tabedoki-edge-proof',repeat('f',64),
    'x-voice-nonce',coalesce(nonce,replace(gen_random_uuid()::text,'-','')),'x-tabedoki-grant',token)::text,true);
end $$;

-- A denied recovery must not fall through to commit or reveal the pending food.
create function pg_temp.recovery_denied(id uuid, request uuid, reason text)
returns void language plpgsql as $$
begin
  perform public.voice_recover_draft(id,request);
  raise exception 'unexpected recovery success: %',reason;
exception when sqlstate 'PT401' or sqlstate 'PT403' or sqlstate 'PT409' or sqlstate 'PT410' then
  if sqlerrm <> reason then raise; end if;
end $$;

create function pg_temp.foods()
returns jsonb language sql as $$
  select '[
    {"name":"牛乳","quantity":1,"unit":"bottle","kind":"best-before","deadline":"2026-12-21","place":"chilled","category":"eggs-dairy","consumption":"drink"},
    {"name":"豆腐","quantity":2,"unit":"pack","kind":"use-by","deadline":"2026-12-17","place":"chilled","category":"soy","consumption":"eat"}
  ]'::jsonb
$$;

create function pg_temp.challenge()
returns text language sql as $$
  select encode(sha256(convert_to(repeat('a',64),'UTF8')),'hex')
$$;

do $$
begin
  if exists (select 1 from pg_roles where rolname='tabedoki_voice_writer' and (rolcanlogin or rolbypassrls or rolsuper))
    or pg_has_role('anon','tabedoki_voice_writer','MEMBER')
    or pg_has_role('authenticated','tabedoki_voice_writer','MEMBER')
    or has_column_privilege('tabedoki_voice_writer','public.user_data','previous','UPDATE')
    or has_column_privilege('tabedoki_voice_writer','public.reminder_subscriptions','endpoint','SELECT')
    or has_table_privilege('anon','tabedoki_voice.links','SELECT')
    or has_table_privilege('authenticated','tabedoki_voice.drafts','UPDATE')
    or has_function_privilege('anon','tabedoki_voice.google_user()','EXECUTE')
    or has_schema_privilege('tabedoki_voice_writer','tabedoki_voice','CREATE')
    or has_function_privilege('authenticated','public.voice_recover_draft(uuid,uuid)','EXECUTE')
    or has_function_privilege('service_role','public.voice_recover_draft(uuid,uuid)','EXECUTE')
    or has_function_privilege('authenticated','tabedoki_voice.recover_draft(uuid,uuid)','EXECUTE')
    or not exists (select 1 from pg_proc where oid='tabedoki_voice.recover_draft(uuid,uuid)'::regprocedure
                    and proowner='tabedoki_voice_writer'::regrole and prosecdef)
    or has_function_privilege('anon','public.voice_authorize(text)','EXECUTE')
    or has_function_privilege('authenticated','public.voice_commit_draft(uuid)','EXECUTE')
    or exists(select 1 from pg_proc where pronamespace='public'::regnamespace and proname like 'voice_%' and prosecdef)
  then raise exception 'voice permissions too broad'; end if;
end $$;
set local role authenticated;
do $$ begin
  perform pg_temp.google(1);
  begin
    perform public.voice_connection();
    raise exception 'unconfigured edge must fail closed';
  exception when sqlstate 'PT403' then null; end;
end $$;
reset role;
-- Managed Auth need not grant USAGE to the restricted machine role.
-- The verified claims JSON can be the only source of the PostgREST subject.
revoke usage on schema auth from tabedoki_voice_writer;
insert into tabedoki_voice.settings(proof_hash) values(sha256(convert_to(repeat('f',64),'UTF8')));
set local role authenticated;
do $$
declare n integer;
begin
  perform pg_temp.google(1);
  perform set_config('request.jwt.claim.sub','',true);
  if public.voice_connection()->'connected' is distinct from 'false'::jsonb then
    raise exception 'verified subject failed without auth schema access';
  end if;
  perform set_config('request.jwt.claim.sub',gen_random_uuid()::text,true);
  begin
    perform public.voice_connection();
    raise exception 'disjoint subject accepted';
  exception when sqlstate 'PT401' then null; end;
  perform pg_temp.google(1,'email');
  begin
    perform public.voice_authorize(pg_temp.challenge());
    raise exception 'non-Google session accepted';
  exception when sqlstate 'PT401' then null; end;
  perform pg_temp.google(1);
  perform set_config('request.headers','{}',true);
  begin
    perform public.voice_authorize(pg_temp.challenge());
    raise exception 'browser bypassed edge proof';
  exception when sqlstate 'PT403' then null; end;
  perform pg_temp.google(3);
  begin
    perform public.voice_authorize(pg_temp.challenge());
    raise exception 'v4 inventory accepted';
  exception when sqlstate 'PT409' then null; end;
  for n in 1..2 loop
    perform pg_temp.google(n);
    perform set_config('fixture.code'||n,public.voice_authorize(pg_temp.challenge())->>'code',true);
    if public.voice_connection()->'connected' is distinct from 'false'::jsonb then
      raise exception 'pending pairing grants access';
    end if;
  end loop;
end $$;

set local role anon;
do $$
declare
  exchanged jsonb;
  n integer;
  first_code text := current_setting('fixture.code1');
begin
  perform pg_temp.machine();
  begin
    perform public.voice_exchange(first_code,repeat('b',64));
    raise exception 'wrong PKCE verifier accepted';
  exception when sqlstate 'PT401' then null; end;
  for n in 1..2 loop
    perform pg_temp.machine();
    exchanged := public.voice_exchange(current_setting('fixture.code'||n),repeat('a',64));
    if (exchanged->>'token') !~ '^[a-f0-9]{64}$' or exchanged->>'grant_id' is null then
      raise exception 'bad exchange response';
    end if;
    perform set_config('fixture.token'||n,exchanged->>'token',true);
  end loop;
  perform pg_temp.machine();
  begin
    perform public.voice_exchange(first_code,repeat('a',64));
    raise exception 'code reused';
  exception when sqlstate 'PT401' then null; end;
end $$;

do $$
declare
  token text := current_setting('fixture.token1');
  request_id uuid := gen_random_uuid();
  first_draft jsonb;
  first_id uuid;
  second_draft jsonb;
  invalid jsonb;
  result jsonb;
begin
  perform pg_temp.machine(repeat('b',64));
  begin
    perform public.voice_create_draft(request_id,pg_temp.foods());
    raise exception 'wrong grant accepted';
  exception when sqlstate 'PT401' then null; end;

  perform pg_temp.machine(token);
  perform set_config('request.headers',
      (current_setting('request.headers')::jsonb - 'x-tabedoki-edge-proof')::text,true);
  begin
    perform public.voice_create_draft(request_id,pg_temp.foods());
    raise exception 'machine bypassed edge';
  exception when sqlstate 'PT403' then null; end;
  perform pg_temp.machine(token);
  for invalid in select unnest(array[
    '[]'::jsonb,'[null]'::jsonb,'{}'::jsonb, '[{}]'::jsonb,
    (select jsonb_agg(pg_temp.foods()->0) from generate_series(1,21)),
    jsonb_set(pg_temp.foods(),'{1,deadline}','"2026-02-29"'),
    jsonb_set(pg_temp.foods(),'{1,quantity}','0'),
    jsonb_set(pg_temp.foods(),'{1,quantity}','1.5'),
    jsonb_set(pg_temp.foods(),'{1,quantity}','"1"'),
    jsonb_set(pg_temp.foods(),'{1,unit}','"丁"'),
    jsonb_set(pg_temp.foods(),'{1,name}','"　"'),
    jsonb_set(pg_temp.foods(),'{1,name}',to_jsonb(U&'\00A0'::text)),
    jsonb_set(pg_temp.foods(),'{1,name}',to_jsonb(repeat('🍎',41))),
    jsonb_set(pg_temp.foods(),'{1,status}','"used"'),
    jsonb_set(pg_temp.foods(),'{1,trackingMode}','null'),
    pg_temp.foods() #- '{1,kind}'
  ]) loop
    begin
      perform public.voice_create_draft(request_id,invalid);
      raise exception 'invalid item accepted: %', invalid;
    exception when sqlstate 'PT400' then null; end;
  end loop;

  perform pg_temp.machine(token,repeat('1',32));
  first_draft := public.voice_create_draft(request_id,pg_temp.foods());
  begin
    perform public.voice_create_draft(request_id,pg_temp.foods());
    raise exception 'machine nonce reused';
  exception when sqlstate 'PT409' then
    if sqlerrm <> 'nonce_reused' then raise; end if;
  end;
  perform pg_temp.machine(token);
  if public.voice_create_draft(request_id,pg_temp.foods()) <> first_draft then
    raise exception 'draft replay changed the pending data';
  end if;
  perform pg_temp.machine(token);
  begin
    perform public.voice_create_draft(request_id,jsonb_set(pg_temp.foods(),'{1,quantity}','3'));
    raise exception 'request id accepted two contents';
  exception when sqlstate 'PT409' then
    if sqlerrm <> 'request_conflict' then raise; end if;
  end;
  -- Recover only the current, exact, uncommitted draft. Never extend the TTL.
  first_id := (first_draft->>'draft_id')::uuid;
  perform pg_temp.machine(token);
  if public.voice_recover_draft(first_id,request_id) is distinct from
       (first_draft || jsonb_build_object('request_id',request_id)) then
    raise exception 'recovery changed the draft';
  end if;
  perform pg_temp.recovery_denied(first_id,request_id,'nonce_reused');
  perform pg_temp.machine(current_setting('fixture.token2'));
  perform pg_temp.recovery_denied(first_id,request_id,'unauthorized');
  perform pg_temp.machine(token);
  perform pg_temp.recovery_denied(first_id,gen_random_uuid(),'unauthorized');
  perform pg_temp.recovery_denied(gen_random_uuid(),request_id,'unauthorized');
  perform set_config('request.headers','{}',true);
  perform pg_temp.recovery_denied(first_id,request_id,'forbidden');
  perform pg_temp.machine(token);
  perform set_config('fixture.ready_request',gen_random_uuid()::text,true);
  second_draft := public.voice_create_draft(current_setting('fixture.ready_request')::uuid,pg_temp.foods());
  perform pg_temp.machine(token);
  begin
    perform pg_temp.recovery_denied(first_id,request_id,'superseded');
    perform public.voice_commit_draft(first_id);
    raise exception 'superseded draft committed';
  exception when sqlstate 'PT409' then
    if sqlerrm <> 'superseded' then raise; end if;
  end;
  perform pg_temp.machine(current_setting('fixture.token2'));
  begin
    perform public.voice_commit_draft((second_draft->>'draft_id')::uuid);
    raise exception 'other owner committed draft';
  exception when sqlstate 'PT403' then null; end;
  perform set_config('fixture.ready',second_draft->>'draft_id',true);
end $$;
reset role;
do $$ begin
  if (select count(*) from tabedoki_voice.drafts) <> 2
    or (select count(*) from tabedoki_voice.drafts where items is not null) <> 1
    or exists(select 1 from public.user_data where revision<>1 or data->'items'<>'[]'::jsonb) then
    raise exception 'draft creation or denial modified inventory';
  end if;
end $$;

-- A newly issued grant for the same account cannot revive the old draft.
savepoint before_rotation;
update tabedoki_voice.links set grant_id=gen_random_uuid()
  where grant_id=(select grant_id from tabedoki_voice.drafts where draft_id=current_setting('fixture.ready')::uuid);
set local role anon;
do $$ begin
  perform pg_temp.machine(current_setting('fixture.token1'));
  perform pg_temp.recovery_denied(current_setting('fixture.ready')::uuid,
    current_setting('fixture.ready_request')::uuid,'unauthorized');
end $$;
rollback to before_rotation;
release savepoint before_rotation;

set local role anon;
do $$
declare
  token text := current_setting('fixture.token1');
  ready uuid := current_setting('fixture.ready')::uuid;
  result jsonb;
  replay jsonb;
begin
  perform pg_temp.machine(token);
  result := public.voice_commit_draft(ready);
  if not (result @> '{"count":2,"revision":2,"replayed":false,"reminder_updated":true}')
    or result->>'receipt_id' is null or result->>'request_id' is null then
    raise exception 'bad confirmation %',result;
  end if;
  perform pg_temp.machine(token);
  perform pg_temp.recovery_denied(ready,(result->>'request_id')::uuid,'already_committed');
  replay := public.voice_commit_draft(ready);
  if replay <> (result || '{"replayed":true}'::jsonb) then raise exception 'different receipt on replay'; end if;
  perform set_config('fixture.saved',result::text,true);
end $$;
reset role;

do $$
declare doc public.user_data;
begin
  select * into strict doc from public.user_data where user_id='10000000-0000-4000-8000-000000000001';
  if doc.revision <> 2 or doc.write_id <> (current_setting('fixture.saved')::jsonb->>'receipt_id')::uuid
     or doc.previous <> '{"version":4,"items":[],"shopping":[],"templates":[]}'::jsonb
     or doc.data - 'items' <> '{"version":5,"shopping":[],"icons":{},"templates":[]}'::jsonb
     or jsonb_array_length(doc.data->'items') <> 2
     or not ((doc.data->'items'->0) @> ((pg_temp.foods()->0) || '{"trackingMode":"volume","volumePercent":100,"initialQuantity":1,"status":"active","lowStock":false}'::jsonb))
     or not ((doc.data->'items'->1) @> ((pg_temp.foods()->1) || '{"trackingMode":"count","initialQuantity":2,"status":"active","lowStock":false}'::jsonb))
     or (doc.data#>>'{items,0,id}') is not distinct from (doc.data#>>'{items,1,id}')
     or exists(select 1 from public.user_data where user_id<>doc.user_id and revision<>1)
     or exists(select 1 from tabedoki_voice.drafts where items is not null)
  then raise exception 'incorrect persisted contents/ownership'; end if;
  if (select count(*) from public.reminder_subscriptions where last_registered_on is not null) <> 1
     or not exists(select 1 from public.reminder_subscriptions where enabled and user_id=doc.user_id
       and last_registered_on = (clock_timestamp() at time zone 'Asia/Tokyo')::date)
  then raise exception 'reminders escaped their owner or updated a disabled subscription'; end if;
end $$;

set local role anon;
do $$
declare token text := current_setting('fixture.token1');
begin
  perform pg_temp.machine(token);
  begin
    perform public.voice_create_draft(gen_random_uuid(),
      jsonb_build_array(pg_temp.foods()->1,pg_temp.foods()->0));
    raise exception 'rapid duplicate not detected';
  exception when sqlstate 'PT409' then
    if sqlerrm <> 'possible_duplicate' then raise; end if;
  end;
  begin
    perform public.voice_create_draft((current_setting('fixture.saved')::jsonb->>'request_id')::uuid,pg_temp.foods());
    raise exception 'committed request accepted';
  exception when sqlstate 'PT409' then
    if sqlerrm <> 'already_committed' then raise; end if;
  end;
end $$;
reset role;
update tabedoki_voice.drafts set committed_at=clock_timestamp()-interval '91 seconds' where receipt_id is not null;
set local role anon;
do $$ begin
  perform pg_temp.machine(current_setting('fixture.token1'));
  perform set_config('fixture.stale_request',gen_random_uuid()::text,true);
  perform set_config('fixture.stale',public.voice_create_draft(
    current_setting('fixture.stale_request')::uuid,pg_temp.foods())->>'draft_id',true);
end $$;
set local role authenticated;
do $$ begin
  perform pg_temp.google(1);
  if not (public.voice_connection() @> '{"connected":true}') then raise exception 'link missing'; end if;
  update public.user_data set write_id=gen_random_uuid(),data=jsonb_set(data,'{icons}','{"coffee":"coffee"}');
end $$;
set local role anon;
do $$
declare result jsonb;
begin
  perform pg_temp.machine(current_setting('fixture.token1'));
  begin
    perform pg_temp.recovery_denied(current_setting('fixture.stale')::uuid,
      current_setting('fixture.stale_request')::uuid,'revision_conflict');
    perform public.voice_commit_draft(current_setting('fixture.stale')::uuid);
    raise exception 'stale writer was not stopped';
  exception when sqlstate 'PT409' then
    if sqlerrm <> 'revision_conflict' then raise; end if;
  end;
  result := public.voice_commit_draft(current_setting('fixture.ready')::uuid);
  if result <> (current_setting('fixture.saved')::jsonb || '{"replayed":true}') then
    raise exception 'later browser update lost the earlier receipt';
  end if;
  perform pg_temp.machine(current_setting('fixture.token1'));
  perform set_config('fixture.expiring_request',gen_random_uuid()::text,true);
  perform set_config('fixture.expiring',public.voice_create_draft(
    current_setting('fixture.expiring_request')::uuid,pg_temp.foods())->>'draft_id',true);
end $$;
reset role;
update tabedoki_voice.drafts set expires_at=clock_timestamp()-interval '1 second'
  where draft_id=current_setting('fixture.expiring')::uuid;
set local role anon;
do $$ begin
  perform pg_temp.machine(current_setting('fixture.token1'));
  begin
    perform pg_temp.recovery_denied(current_setting('fixture.expiring')::uuid,
      current_setting('fixture.expiring_request')::uuid,'expired');
    perform public.voice_commit_draft(current_setting('fixture.expiring')::uuid);
    raise exception 'expired draft committed';
  exception when sqlstate 'PT410' then null; end;
  perform set_config('fixture.revoking_request',gen_random_uuid()::text,true);
  perform set_config('fixture.revoking',public.voice_create_draft(
    current_setting('fixture.revoking_request')::uuid,pg_temp.foods())->>'draft_id',true);
end $$;
set local role authenticated;
do $$ begin
  perform pg_temp.google(1);
  perform set_config('fixture.pending',public.voice_authorize(pg_temp.challenge())->>'code',true);
  if public.voice_revoke() <> '{"revoked":true}'::jsonb or public.voice_connection()->'connected' <> 'false'::jsonb then
    raise exception 'revocation failed';
  end if;
  perform pg_temp.google(2);
  if public.voice_connection()->'connected' <> 'true'::jsonb then raise exception 'another user lost access'; end if;
end $$;
set local role anon;
do $$ begin
  perform pg_temp.machine(current_setting('fixture.token1'));
  begin
    perform pg_temp.recovery_denied(current_setting('fixture.revoking')::uuid,
      current_setting('fixture.revoking_request')::uuid,'unauthorized');
    perform public.voice_commit_draft(current_setting('fixture.revoking')::uuid);
    raise exception 'revoked draft committed';
  exception when sqlstate 'PT401' then null; end;
  begin
    perform public.voice_exchange(current_setting('fixture.pending'),repeat('a',64));
    raise exception 'revoked pairing redeemed';
  exception when sqlstate 'PT401' then null; end;
end $$;
reset role;

-- Failure after the inventory UPDATE must roll back the inventory and allow
-- the same draft to be retried. A reminder failure must not do the same.
create function pg_temp.fail_write() returns trigger language plpgsql as $$
begin raise exception 'simulated failure' using errcode='P7001'; end $$;
create trigger fail_receipt before update on tabedoki_voice.drafts
  for each row when (NEW.receipt_id is not null) execute function pg_temp.fail_write();
set local role anon;
do $$
declare id uuid;
begin
  perform pg_temp.machine(current_setting('fixture.token2'));
  id := (public.voice_create_draft(gen_random_uuid(),pg_temp.foods())->>'draft_id')::uuid;
  perform set_config('fixture.atomic',id::text,true);
  perform pg_temp.machine(current_setting('fixture.token2'));
  begin
    perform public.voice_commit_draft(id);
    raise exception 'receipt failure was ignored';
  exception when sqlstate 'P7001' then null; end;
end $$;
reset role;
drop trigger fail_receipt on tabedoki_voice.drafts;
do $$ begin
  if not exists(select 1 from public.user_data where user_id = '10000000-0000-4000-8000-000000000002'
      and revision=1 and data->'items'='[]'::jsonb)
    or exists(select 1 from public.reminder_subscriptions
       where user_id = '10000000-0000-4000-8000-000000000002' and last_registered_on is not null)
    or not exists(select 1 from public.user_data where user_id = '10000000-0000-4000-8000-000000000001'
       and revision=3 and jsonb_array_length(data->'items')=2 and data->'icons'='{"coffee":"coffee"}'::jsonb)
  then raise exception 'atomic rollback, stale write or revocation failed'; end if;
end $$;
create trigger fail_notifications before update on public.reminder_subscriptions
  for each row execute function pg_temp.fail_write();
set local role anon;
do $$
declare saved jsonb;
begin
  perform pg_temp.machine(current_setting('fixture.token2'));
  saved := public.voice_commit_draft(current_setting('fixture.atomic')::uuid);
  if not (saved @> '{"reminder_updated":false,"count":2,"revision":2,"replayed":false}') then
    raise exception 'reminder failure mishandled';
  end if;
end $$;
reset role;
drop trigger fail_notifications on public.reminder_subscriptions;
delete from public.reminder_subscriptions where user_id='10000000-0000-4000-8000-000000000002';
set local role anon;
do $$
declare id uuid;
begin
  perform pg_temp.machine(current_setting('fixture.token2'));
  id := (public.voice_create_draft(gen_random_uuid(),jsonb_build_array(pg_temp.foods()->0))->>'draft_id')::uuid;
  perform pg_temp.machine(current_setting('fixture.token2'));
  if not (public.voice_commit_draft(id) @> '{"reminder_updated":false,"count":1,"revision":3}') then
    raise exception 'reported nonexistent reminder subscription';
  end if;
end $$;
reset role;

update public.user_data set data=jsonb_set(data,'{items}',
  (select jsonb_agg(jsonb_build_object('id',n)) from generate_series(1,3000) n))
  where user_id='10000000-0000-4000-8000-000000000002';
set local role anon;
do $$ begin
  perform pg_temp.machine(current_setting('fixture.token2'));
  begin
    perform public.voice_create_draft(gen_random_uuid(),jsonb_build_array(pg_temp.foods()->1));
    raise exception 'overfilled inventory accepted';
  exception when sqlstate 'PT409' then
    if sqlerrm <> 'inventory_full' then raise; end if;
  end;
end $$;
reset role;
update tabedoki_voice.links set expires_at=clock_timestamp()-interval '1 second';
set local role anon;
do $$ begin
  perform pg_temp.machine(current_setting('fixture.token2'));
  begin
    perform public.voice_commit_draft(current_setting('fixture.atomic')::uuid);
    raise exception 'expired grant accessed past receipt';
  exception when sqlstate 'PT401' then null; end;
end $$;
set local role authenticated;
do $$ begin
  perform pg_temp.google(2);
  perform set_config('fixture.late',public.voice_authorize(pg_temp.challenge())->>'code',true);
end $$;
reset role;
update tabedoki_voice.links set code_until=clock_timestamp()-interval '1 second';
set local role anon;
do $$ begin
  perform pg_temp.machine();
  begin
    perform public.voice_exchange(current_setting('fixture.late'),repeat('a',64));
    raise exception 'expired code redeemed';
  exception when sqlstate 'PT410' then null; end;
end $$;
reset role;
rollback;
select 'PASS: restricted voice pairing, drafts, authorization, atomicity, conflict and replay' as result;
