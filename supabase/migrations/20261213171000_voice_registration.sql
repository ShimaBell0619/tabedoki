-- Voice registration is disabled until an administrator provisions the edge
-- proof digest out of band. Never put a credential in a migration or log.
-- Only the six invoker wrappers below belong in an exposed schema.
begin;
create role tabedoki_voice_writer nologin noinherit nobypassrls;
grant tabedoki_voice_writer to current_user with inherit false, set true;
create schema tabedoki_voice;
revoke all on schema tabedoki_voice from public, anon, authenticated, service_role;
grant usage, create on schema tabedoki_voice to tabedoki_voice_writer;
grant usage on schema public, auth to tabedoki_voice_writer;
grant execute on function auth.uid() to tabedoki_voice_writer;

create table tabedoki_voice.settings (
  singleton boolean primary key default true check (singleton),
  proof_hash bytea not null check (octet_length(proof_hash) = 32)
);
-- Keep the existing connection until the pending exchange succeeds. A new
-- approval cancels an unredeemed code; revoking cancels both.
create table tabedoki_voice.links (
  user_id uuid primary key references auth.users(id) on delete cascade,
  code_hash bytea unique,
  challenge bytea,
  code_until timestamptz,
  grant_id uuid unique,
  token_hash bytea unique,
  connected_at timestamptz,
  expires_at timestamptz
);
create table tabedoki_voice.nonces (
  nonce text primary key,
  created_at timestamptz not null default clock_timestamp()
);
-- A committed draft becomes a small receipt. No second copy of the food
-- list is retained after commit, supersession or revocation.
create table tabedoki_voice.drafts (
  draft_id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  grant_id uuid not null,
  request_id uuid not null,
  payload_hash bytea not null,
  batch_hash bytea not null,
  committed_at timestamptz,
  items jsonb,
  item_count integer not null check (item_count between 1 and 20),
  base_revision bigint not null,
  expires_at timestamptz not null,
  receipt_id uuid unique,
  saved_revision bigint,
  reminder_updated boolean,
  unique(user_id, request_id)
);
create index voice_batch_receipts on tabedoki_voice.drafts(user_id,batch_hash,committed_at)
  where committed_at is not null;
revoke all on all tables in schema tabedoki_voice from public, anon, authenticated, service_role;
grant select on tabedoki_voice.settings to tabedoki_voice_writer;
grant select, insert, update, delete on tabedoki_voice.links to tabedoki_voice_writer;
grant select, insert, delete on tabedoki_voice.nonces to tabedoki_voice_writer;
grant select, insert, update on tabedoki_voice.drafts to tabedoki_voice_writer;
alter table tabedoki_voice.settings enable row level security;
alter table tabedoki_voice.links enable row level security;
alter table tabedoki_voice.nonces enable row level security;
alter table tabedoki_voice.drafts enable row level security;
create policy voice_proof on tabedoki_voice.settings for select to tabedoki_voice_writer using (true);
create policy voice_link on tabedoki_voice.links to tabedoki_voice_writer using (true) with check (true);
create policy voice_nonce on tabedoki_voice.nonces to tabedoki_voice_writer using (true) with check (true);
create policy voice_draft on tabedoki_voice.drafts to tabedoki_voice_writer
  using (user_id = nullif(current_setting('tabedoki_voice.owner_id',true),'')::uuid)
  with check (user_id = nullif(current_setting('tabedoki_voice.owner_id',true),'')::uuid);

-- This NOLOGIN role can neither create an inventory nor replace a backup.
-- Only code that has checked a Google session or a linked capability sets
-- this transaction-local scope. No normal user is granted this role.
grant select(user_id,data,revision,write_id), update(data,write_id)
  on public.user_data to tabedoki_voice_writer;
create policy voice_load on public.user_data for select to tabedoki_voice_writer
  using (user_id = nullif(current_setting('tabedoki_voice.owner_id',true),'')::uuid);
create policy voice_save on public.user_data for update to tabedoki_voice_writer
  using (user_id = nullif(current_setting('tabedoki_voice.owner_id',true),'')::uuid)
  with check (user_id = nullif(current_setting('tabedoki_voice.owner_id',true),'')::uuid);
grant select(user_id, enabled), update(last_registered_on)
  on public.reminder_subscriptions to tabedoki_voice_writer;
create policy voice_reminder_read on public.reminder_subscriptions for select to tabedoki_voice_writer
  using (enabled and user_id = nullif(current_setting('tabedoki_voice.owner_id',true),'')::uuid);
create policy voice_reminder_update on public.reminder_subscriptions for update to tabedoki_voice_writer
  using (enabled and user_id = nullif(current_setting('tabedoki_voice.owner_id',true),'')::uuid)
  with check (enabled and user_id = nullif(current_setting('tabedoki_voice.owner_id',true),'')::uuid);

set local role tabedoki_voice_writer;

create function tabedoki_voice.check_edge(machine boolean)
returns void language plpgsql set search_path = '' as $$
declare
  headers jsonb := nullif(current_setting('request.headers',true),'')::jsonb;
  proof text := headers->>'x-tabedoki-edge-proof';
  nonce_value text := headers->>'x-voice-nonce';
begin
  -- A public Supabase key alone must not provide a second path around the
  -- Edge Function's origin, signature, timestamp and request validation.
  if proof is null or proof !~ '^[0-9a-f]{64}$' or not exists (
    select 1 from tabedoki_voice.settings where proof_hash = sha256(convert_to(proof,'UTF8'))
  ) then raise sqlstate 'PT403' using message = 'forbidden'; end if;
  if machine then
    if nonce_value is null or nonce_value !~ '^[0-9a-f]{32}$' then
      raise sqlstate 'PT403' using message = 'forbidden';
    end if;
    delete from tabedoki_voice.nonces where created_at <= clock_timestamp() - interval '150 seconds';
    insert into tabedoki_voice.nonces(nonce) values (nonce_value) on conflict do nothing;
    if not found then raise sqlstate 'PT409' using message = 'nonce_reused'; end if;
  end if;
end $$;

create function tabedoki_voice.google_user()
returns uuid language plpgsql set search_path = '' as $$
declare
  claims jsonb := nullif(current_setting('request.jwt.claims',true),'')::jsonb;
  uid uuid := auth.uid();
begin
  perform tabedoki_voice.check_edge(false);
  if uid is null or claims->>'sub' is distinct from uid::text or claims->>'is_anonymous' = 'true'
    or claims->>'client_id' is not null
    or not coalesce(claims->'app_metadata'->>'provider' = 'google'
      or claims->'app_metadata'->'providers' @> '["google"]'::jsonb, false) then
    raise sqlstate 'PT401' using message = 'unauthorized';
  end if;
  perform set_config('tabedoki_voice.owner_id',uid::text,true);
  return uid;
end $$;

create function tabedoki_voice.random_token()
returns text language sql volatile set search_path = '' as $$
  select encode(sha256(uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid())),'hex')
$$;

create function tabedoki_voice.authorize_link(p_challenge text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := tabedoki_voice.google_user();
  code text := tabedoki_voice.random_token();
  until_time timestamptz := clock_timestamp() + interval '5 minutes';
begin
  if p_challenge is null or p_challenge !~ '^[0-9a-f]{64}$' then
    raise sqlstate 'PT400' using message = 'invalid_input';
  end if;
  if not exists(select 1 from public.user_data where user_id = uid and data @> '{"version":5}') then
    raise sqlstate 'PT409' using message = 'inventory_unavailable';
  end if;
  insert into tabedoki_voice.links(user_id,code_hash,challenge,code_until)
    values (uid,sha256(convert_to(code,'UTF8')),decode(p_challenge,'hex'),until_time)
    on conflict(user_id) do update set code_hash = excluded.code_hash,
      challenge = excluded.challenge, code_until = excluded.code_until;
  return jsonb_build_object('code',code,'expires_at',until_time);
end $$;

create function tabedoki_voice.connection_status()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := tabedoki_voice.google_user();
  link tabedoki_voice.links;
begin
  -- Expired drafts cannot be committed. Discard their contents on the
  -- next account check even if the owner never starts another draft.
  update tabedoki_voice.drafts set items = null
    where user_id = uid and items is not null and expires_at <= clock_timestamp();
  select * into link from tabedoki_voice.links where user_id = uid and expires_at > clock_timestamp();
  return jsonb_build_object('connected',found,'connected_at',link.connected_at,'expires_at',link.expires_at);
end $$;

create function tabedoki_voice.revoke_link()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := tabedoki_voice.google_user();
  removed boolean;
begin
  delete from tabedoki_voice.links where user_id = uid;
  removed := found;
  update tabedoki_voice.drafts set items = null where user_id = uid and items is not null;
  return jsonb_build_object('revoked',removed);
end $$;

create function tabedoki_voice.exchange_code(p_code text, p_verifier text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  uid uuid;
  token text := tabedoki_voice.random_token();
  grant_key uuid := gen_random_uuid();
  starts timestamptz;
begin
  perform tabedoki_voice.check_edge(true);
  if p_code is null or p_code !~ '^[0-9a-f]{64}$' or p_verifier is null or p_verifier !~ '^[0-9a-f]{64}$' then
    raise sqlstate 'PT401' using message = 'unauthorized';
  end if;
  select user_id into uid from tabedoki_voice.links
    where code_hash = sha256(convert_to(p_code,'UTF8'))
      and challenge = sha256(convert_to(p_verifier,'UTF8')) for update;
  starts := clock_timestamp();
  if uid is null then raise sqlstate 'PT401' using message = 'unauthorized'; end if;
  update tabedoki_voice.links set code_hash = null, challenge = null, code_until = null,
    grant_id = grant_key, token_hash = sha256(convert_to(token,'UTF8')),
    connected_at = starts, expires_at = starts + interval '30 days'
    where user_id = uid and code_until > starts;
  if not found then raise sqlstate 'PT410' using message = 'expired'; end if;
  perform set_config('tabedoki_voice.owner_id',uid::text,true);
  update tabedoki_voice.drafts set items = null where user_id = uid and items is not null;
  return jsonb_build_object('grant_id',grant_key,'token',token,'expires_at',starts + interval '30 days');
end $$;

-- Serialise issuance, revocation and commits on the same link. Always take
-- this lock before the inventory lock, and never infer ownership from input.
create function tabedoki_voice.require_link()
returns tabedoki_voice.links language plpgsql set search_path = '' as $$
declare
  raw_token text := nullif(current_setting('request.headers',true),'')::jsonb->>'x-tabedoki-grant';
  link tabedoki_voice.links;
begin
  perform tabedoki_voice.check_edge(true);
  if raw_token is null or raw_token !~ '^[0-9a-f]{64}$' then
    raise sqlstate 'PT401' using message = 'unauthorized';
  end if;
  select * into link from tabedoki_voice.links
    where token_hash = sha256(convert_to(raw_token,'UTF8')) for update;
  if not found or link.expires_at <= clock_timestamp() then
    raise sqlstate 'PT401' using message = 'unauthorized';
  end if;
  perform set_config('tabedoki_voice.owner_id',link.user_id::text,true);
  return link;
end $$;

-- Mirror the public FoodForm fields. Never accept IDs, statuses or a whole
-- user document from the caller. Absolute dates use the app's local day.
create function tabedoki_voice.validate_items(items jsonb)
returns void language plpgsql set search_path = '' as $$
declare
  item jsonb;
  due text;
begin
  if jsonb_typeof(items) is distinct from 'array' then
    raise sqlstate 'PT400' using message = 'invalid_input';
  end if;
  if jsonb_array_length(items) not between 1 and 20 or octet_length(items::text) > 24576 then
    raise sqlstate 'PT400' using message = 'invalid_input';
  end if;
  for item in select value from jsonb_array_elements(items) loop
    if jsonb_typeof(item) <> 'object' then raise sqlstate 'PT400' using message = 'invalid_input'; end if;
    due := item->>'deadline';
    if not coalesce(
      item - array['name','quantity','unit','kind','deadline','category','place','consumption','trackingMode'] = '{}'::jsonb
      and jsonb_typeof(item->'name') = 'string'
      and length(regexp_replace(item->>'name',U&'[\+010000-\+10FFFF]', 'xx','g')) between 1 and 80
      and item->>'name' !~ '[[:cntrl:]]'
      and item->>'name' = btrim(item->>'name',
        U&' \00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF')
      and jsonb_typeof(item->'quantity') = 'number'
      and item->>'quantity' ~ '^[1-9][0-9]{0,2}$'
      and item->>'kind' in ('best-before','use-by')
      and item->>'unit' in ('item','piece','pack','bag','bottle')
      and item->>'place' in ('chilled','frozen','pantry')
      and item->>'category' in ('eggs-dairy','produce','meat-fish','soy','staples','retort-canned','condiments','other')
      and item->>'consumption' in ('eat','use','drink')
      and (not (item ? 'trackingMode') or item->>'trackingMode' in ('count','volume'))
      and due ~ '^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}$'
      and pg_input_is_valid(due,'date')
      ,false) then
      raise sqlstate 'PT400' using message = 'invalid_input';
    end if;
  end loop;
end $$;

create function tabedoki_voice.create_draft(p_request_id uuid, p_items jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  link tabedoki_voice.links := tabedoki_voice.require_link();
  draft tabedoki_voice.drafts;
  fingerprint bytea;
  batch_key bytea;
  version_now bigint;
  item_total integer;
begin
  if p_request_id is null then raise sqlstate 'PT400' using message = 'invalid_input'; end if;
  perform tabedoki_voice.validate_items(p_items);
  fingerprint := sha256(convert_to(p_items::text,'UTF8'));
  select * into draft from tabedoki_voice.drafts
    where user_id = link.user_id and request_id = p_request_id;
  if found then
    if draft.payload_hash <> fingerprint or draft.grant_id <> link.grant_id then
      raise sqlstate 'PT409' using message = 'request_conflict';
    elsif draft.receipt_id is not null then
      raise sqlstate 'PT409' using message = 'already_committed';
    elsif draft.expires_at <= clock_timestamp() then
      raise sqlstate 'PT410' using message = 'expired';
    elsif draft.items is null then
      raise sqlstate 'PT409' using message = 'superseded';
    end if;
  else
    -- A fresh voice turn can have a new request ID. Detect an accidental
    -- repeat using spoken fields, not item order or inferred UI defaults.
    select sha256(convert_to(jsonb_agg(fields order by fields)::text,'UTF8')) into batch_key
      from (select jsonb_build_array(lower(normalize(f->>'name',NFKC)), f->'quantity',
         f->'unit', f->'kind', f->'deadline') as fields from jsonb_array_elements(p_items) f) normalized;
    if exists(select 1 from tabedoki_voice.drafts where user_id = link.user_id
        and batch_hash = batch_key and committed_at > clock_timestamp() - interval '90 seconds') then
      raise sqlstate 'PT409' using message = 'possible_duplicate';
    end if;
    select revision, jsonb_array_length(data->'items') into version_now,item_total
      from public.user_data where user_id = link.user_id and data @> '{"version":5}';
    if not found then raise sqlstate 'PT409' using message = 'inventory_unavailable'; end if;
    if item_total + jsonb_array_length(p_items) > 3000 then
      raise sqlstate 'PT409' using message = 'inventory_full';
    end if;
    update tabedoki_voice.drafts set items = null where user_id = link.user_id and items is not null;
    insert into tabedoki_voice.drafts(user_id, grant_id, request_id, payload_hash, batch_hash, items, item_count, base_revision, expires_at)
      values (link.user_id, link.grant_id, p_request_id, fingerprint, batch_key, p_items, jsonb_array_length(p_items),
            version_now, least(link.expires_at, clock_timestamp() + interval '10 minutes'))
      returning * into draft;
  end if;
  return jsonb_build_object('draft_id',draft.draft_id,'expires_at',draft.expires_at,'items',draft.items);
end $$;

create function tabedoki_voice.commit_draft(p_draft_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  link tabedoki_voice.links := tabedoki_voice.require_link();
  draft tabedoki_voice.drafts;
  doc jsonb;
  current_revision bigint;
  result_revision bigint;
  confirmed boolean;
  result_receipt uuid := gen_random_uuid();
  item jsonb;
  mode text;
  additions jsonb := '[]'::jsonb;
  notified boolean;
  replayed boolean;
begin
  select * into draft from tabedoki_voice.drafts
    where user_id = link.user_id and grant_id = link.grant_id and draft_id = p_draft_id for update;
  if not found then raise sqlstate 'PT403' using message = 'forbidden'; end if;
  replayed := draft.receipt_id is not null;
  if not replayed then
    if draft.expires_at <= clock_timestamp() then raise sqlstate 'PT410' using message = 'expired'; end if;
    if draft.items is null then raise sqlstate 'PT409' using message = 'superseded'; end if;

    select data,revision into doc,current_revision from public.user_data
      where user_id = link.user_id and data @> '{"version":5}' for update;
    if not found then raise sqlstate 'PT409' using message = 'inventory_unavailable'; end if;
    if current_revision <> draft.base_revision then raise sqlstate 'PT409' using message = 'revision_conflict'; end if;
    if jsonb_array_length(doc->'items') + draft.item_count > 3000 then
      raise sqlstate 'PT409' using message = 'inventory_full';
    end if;

    for item in select value from jsonb_array_elements(draft.items) loop
      mode := coalesce(item->>'trackingMode', case when item->>'unit' = 'bottle' and
        item->>'name' ~ '牛乳|ミルク|ジュース|飲料|ドリンク|お茶|しょうゆ|醤油|みりん|酢|食用油|オリーブオイル|ソース|ドレッシング|めんつゆ|白だし'
        then 'volume' else 'count' end);
      item := item || jsonb_build_object('id',gen_random_uuid(),'initialQuantity',item->'quantity',
          'trackingMode',mode,'status','active','lowStock',false);
      if mode = 'volume' then item := item || '{"volumePercent":100}'::jsonb; end if;
      additions := additions || jsonb_build_array(item);
    end loop;

    doc := jsonb_set(doc,'{items}',(doc->'items') || additions,false);
    if octet_length(doc::text) > 5242880 then raise sqlstate 'PT409' using message = 'inventory_full'; end if;
    if least(draft.expires_at,link.expires_at) <= clock_timestamp() then
      raise sqlstate 'PT410' using message = 'expired';
    end if;
    update public.user_data set data = doc, write_id = result_receipt
      where user_id = link.user_id and revision = draft.base_revision
      returning revision, write_id = result_receipt and data = doc into result_revision,confirmed;
    if not found or not confirmed or result_revision <> draft.base_revision + 1 then
      raise sqlstate 'PT409' using message = 'revision_conflict';
    end if;

    -- Delivery preferences are secondary. A reminder failure must not cause
    -- the client to retry an otherwise successful food registration.
    begin
      update public.reminder_subscriptions
        set last_registered_on = (clock_timestamp() at time zone 'Asia/Tokyo')::date
        where user_id = link.user_id and enabled;
      notified := found;
    exception when others then
      notified := false;
    end;

    update tabedoki_voice.drafts set items = null, receipt_id = result_receipt, committed_at = clock_timestamp(),
      saved_revision = result_revision, reminder_updated = notified
      where draft_id = p_draft_id returning * into strict draft;
  end if;
  return jsonb_build_object('receipt_id',draft.receipt_id,'request_id',draft.request_id,'count',draft.item_count,
    'revision',draft.saved_revision,'replayed',replayed,'reminder_updated',draft.reminder_updated);
end $$;

-- No private helper is callable by a browser or a machine. Only the six
-- fully guarded entry points below are reachable through PostgREST.
revoke all on all functions in schema tabedoki_voice from public, anon, authenticated, service_role;
grant execute on function tabedoki_voice.authorize_link(text) to authenticated;
grant execute on function tabedoki_voice.connection_status() to authenticated;
grant execute on function tabedoki_voice.revoke_link() to authenticated;
grant execute on function tabedoki_voice.exchange_code(text, text) to anon;
grant execute on function tabedoki_voice.create_draft(uuid, jsonb) to anon;
grant execute on function tabedoki_voice.commit_draft(uuid) to anon;
reset role;
revoke create on schema tabedoki_voice from tabedoki_voice_writer;
grant usage on schema tabedoki_voice to authenticated, anon;

create function public.voice_authorize(p_challenge text)
returns jsonb language sql security invoker set search_path = '' as $$
  select tabedoki_voice.authorize_link(p_challenge)
$$;
revoke all on function public.voice_authorize(text) from public, anon, authenticated, service_role;
grant execute on function public.voice_authorize(text) to authenticated;

create function public.voice_connection()
returns jsonb language sql security invoker set search_path = '' as $$
  select tabedoki_voice.connection_status()
$$;
revoke all on function public.voice_connection() from public, anon, authenticated, service_role;
grant execute on function public.voice_connection() to authenticated;

create function public.voice_revoke()
returns jsonb language sql security invoker set search_path = '' as $$
  select tabedoki_voice.revoke_link()
$$;
revoke all on function public.voice_revoke() from public, anon, authenticated, service_role;
grant execute on function public.voice_revoke() to authenticated;

create function public.voice_exchange(p_code text, p_verifier text)
returns jsonb language sql security invoker set search_path = '' as $$
  select tabedoki_voice.exchange_code(p_code, p_verifier)
$$;
revoke all on function public.voice_exchange(text, text) from public, anon, authenticated, service_role;
grant execute on function public.voice_exchange(text, text) to anon;

create function public.voice_create_draft(p_request_id uuid, p_items jsonb)
returns jsonb language sql security invoker set search_path = '' as $$
  select tabedoki_voice.create_draft(p_request_id, p_items)
$$;
revoke all on function public.voice_create_draft(uuid, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.voice_create_draft(uuid, jsonb) to anon;

create function public.voice_commit_draft(p_draft_id uuid)
returns jsonb language sql security invoker set search_path = '' as $$
  select tabedoki_voice.commit_draft(p_draft_id)
$$;
revoke all on function public.voice_commit_draft(uuid) from public, anon, authenticated, service_role;
grant execute on function public.voice_commit_draft(uuid) to anon;

commit;
