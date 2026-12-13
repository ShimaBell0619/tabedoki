-- Use the same verified grant, replay ledger and per-owner RLS
-- as create/commit. Recovery never creates/replaces a draft or saves stock.
begin;
grant create on schema tabedoki_voice to tabedoki_voice_writer;
set local role tabedoki_voice_writer;

-- The restricted writer may lack USAGE on Supabase's managed auth schema.
-- Preserve the existing private ACL and use only verified server-side claims.
create or replace function tabedoki_voice.google_user()
returns uuid language plpgsql set search_path = '' as $$
declare
  claims jsonb := nullif(current_setting('request.jwt.claims',true),'')::jsonb;
  uid uuid;
begin
  perform tabedoki_voice.check_edge(false);
  -- These transaction-local claims are set by PostgREST after verifying the bearer token.
  uid := coalesce(nullif(current_setting('request.jwt.claim.sub',true),''), claims->>'sub')::uuid;
  if uid is null or claims->>'sub' is distinct from uid::text or claims->>'is_anonymous' = 'true'
    or claims->>'client_id' is not null
    or not coalesce(claims->'app_metadata'->>'provider' = 'google'
      or claims->'app_metadata'->'providers' @> '["google"]'::jsonb, false) then
    raise sqlstate 'PT401' using message = 'unauthorized';
  end if;
  perform set_config('tabedoki_voice.owner_id',uid::text,true);
  return uid;
end $$;

create function tabedoki_voice.recover_draft(p_draft_id uuid, p_request_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  link tabedoki_voice.links := tabedoki_voice.require_link();
  draft tabedoki_voice.drafts;
  current_revision bigint;
  valid_until timestamptz;
begin
  if p_draft_id is null or p_request_id is null then
    raise sqlstate 'PT400' using message = 'invalid_input';
  end if;
  -- Same lock order as commit: link, exact draft, then inventory.
  select * into draft from tabedoki_voice.drafts
    where user_id = link.user_id and grant_id = link.grant_id
      and draft_id = p_draft_id and request_id = p_request_id for share;
  if not found then raise sqlstate 'PT401' using message = 'unauthorized'; end if;
  if draft.receipt_id is not null or draft.committed_at is not null then
    raise sqlstate 'PT409' using message = 'already_committed';
  end if;
  valid_until := least(draft.expires_at,link.expires_at);
  if valid_until <= clock_timestamp() then raise sqlstate 'PT410' using message = 'expired'; end if;
  if draft.items is null then raise sqlstate 'PT409' using message = 'superseded'; end if;
  perform tabedoki_voice.validate_items(draft.items);
  if draft.item_count <> jsonb_array_length(draft.items)
     or draft.payload_hash <> sha256(convert_to(draft.items::text,'UTF8')) then
    raise sqlstate 'PT409' using message = 'request_conflict';
  end if;

  select revision into current_revision from public.user_data
    where user_id = link.user_id and data @> '{"version":5}' for share;
  if not found then raise sqlstate 'PT409' using message = 'inventory_unavailable'; end if;
  if current_revision <> draft.base_revision then raise sqlstate 'PT409' using message = 'revision_conflict'; end if;
  -- A concurrent edit can have held a row lock until after the TTL.
  if valid_until <= clock_timestamp() then raise sqlstate 'PT410' using message = 'expired'; end if;
  return jsonb_build_object('draft_id',draft.draft_id, 'request_id',draft.request_id,
    'expires_at',valid_until, 'items',draft.items);
end $$;
revoke all on function tabedoki_voice.recover_draft(uuid,uuid) from public, anon, authenticated, service_role;
grant execute on function tabedoki_voice.recover_draft(uuid,uuid) to anon;
reset role;
revoke create on schema tabedoki_voice from tabedoki_voice_writer;

create function public.voice_recover_draft(p_draft_id uuid, p_request_id uuid)
returns jsonb language sql security invoker set search_path = '' as $$
  select tabedoki_voice.recover_draft(p_draft_id,p_request_id)
$$;
revoke all on function public.voice_recover_draft(uuid,uuid) from public, anon, authenticated, service_role;
grant execute on function public.voice_recover_draft(uuid,uuid) to anon;
commit;
