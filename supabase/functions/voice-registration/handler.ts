type Fields = Record<string, unknown>;
type Env = (key: string) => string | undefined;
type Transport = (url: string, init: RequestInit) => Promise<Response>;
type Config = {
  origin: string;
  supabase: string;
  publishableKey: string;
  siteSecret: string;
  proof: string;
};

const text = new TextEncoder();
const isHex = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const isUuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const timestamp = (v: unknown) => typeof v === 'string' && Number.isFinite(Date.parse(v));
const object = (v: unknown): v is Fields => !!v && typeof v === 'object' && !Array.isArray(v);
const only = (v: Fields, keys: string[]) => Object.keys(v).every(key => keys.includes(key));
const bytes = (hex: string) => new Uint8Array(hex.match(/../g)!.map(s => parseInt(s, 16)));

function configuration(env: Env): Config | null {
  if (env('VOICE_ENABLED') !== 'true') return null;
  try {
    const origin = env('VOICE_APP_ORIGIN') ?? '';
    const supabase = env('SUPABASE_URL') ?? '';
    const publishableKey = JSON.parse(env('SUPABASE_PUBLISHABLE_KEYS') ?? '{}').default;
    const proof = env('VOICE_EDGE_PROOF');
    const siteSecret = env('VOICE_SITE_SECRET');
    if (![origin, supabase].every(s => s.startsWith('https://') && new URL(s).origin === s)
      || typeof publishableKey !== 'string' || !publishableKey.startsWith('sb_publishable_')
      || !isHex(proof) || !isHex(siteSecret) || siteSecret === proof) return null;
    return { origin, supabase, publishableKey, proof, siteSecret };
  } catch { return null; }
}

const messages = {
  disabled: '音声登録は現在利用できません。',
  invalid_input: '入力内容を確認してください。',
  unauthorized: '認証情報を確認できません。',
  forbidden: 'この操作は許可されていません。',
  expired: '有効期限が切れました。',
  superseded: '修正後の新しい下書きを確認してください。',
  revision_conflict: '在庫が更新されました。登録内容を再確認してください。',
  request_conflict: '以前の下書きと内容が異なります。',
  already_committed: 'この登録はすでに確定しています。',
  possible_duplicate: '直前と同じ登録です。重複しないよう処理を保留しました。',
  nonce_reused: '同じ署名は再使用できません。',
  inventory_full: '在庫の登録上限に達しています。',
  inventory_unavailable: 'クラウド在庫を確認できません。',
  unavailable: '結果を確認できません。新規登録せず同じ処理の結果を再確認してください。',
} as const;

class Fault extends Error {
  status: number;
  code: keyof typeof messages;
  constructor(status: number, code: keyof typeof messages) {
    super(messages[code]);
    this.status = status;
    this.code = code;
  }
}
function invalid(): never { throw new Fault(400, 'invalid_input'); }
function denied(): never { throw new Fault(401, 'unauthorized'); }
function unavailable(): never { throw new Fault(503, 'unavailable'); }

// Supabase の匿名キーは認証の代わりではない。Web 管理操作のみ、本人の JWT を Auth と RPC に渡す。
async function googleAuth(request: Request, config: Config, send: Transport): Promise<string> {
  const authorization = request.headers.get('authorization') ?? '';
  if (authorization.length > 8192 || !/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/i.test(authorization)) denied();
  const auth = await send(config.supabase + '/auth/v1/user', {
    method: 'GET', headers: { apikey: config.publishableKey, authorization },
    redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  if ([401, 403].includes(auth.status)) denied();
  if (!auth.ok) unavailable();
  const user = await auth.json();
  const meta = user?.app_metadata;
  if (!user?.id || user.is_anonymous === true || (meta?.provider !== 'google'
    && !(Array.isArray(meta?.providers) && meta.providers.includes('google')))) throw new Fault(403, 'forbidden');
  return authorization;
}

// 環境ごとに異なる鍵を使い、パス・時刻・nonce・委任トークン・受信した本文そのものを一緒に検証。
// 成功したリクエストの nonce は、処理と同じトランザクションで DB が消費する。
async function signedHeaders(request: Request, config: Config, path: string, raw: Uint8Array<ArrayBuffer>) {
  const h = request.headers;
  const time = h.get('x-voice-timestamp') ?? '';
  const nonce = h.get('x-voice-nonce') ?? '';
  const signature = h.get('x-voice-signature');
  const grant = h.get('x-tabedoki-grant');
  if (h.has('origin') || h.has('authorization') || !isHex(signature) || !/^\d{10}$/.test(time)
    || Math.abs(Math.floor(Date.now() / 1000) - Number(time)) > 60 || !/^[0-9a-f]{32}$/.test(nonce)
    || (path === '/pairing/exchange' ? grant !== null : !isHex(grant))) denied();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', raw));
  const bodyHash = Array.from(digest, n => n.toString(16).padStart(2, '0')).join('');
  const message = ['v1', 'POST', path, time, nonce, grant ?? '', bodyHash].join('\n');
  const key = await crypto.subtle.importKey('raw', bytes(config.siteSecret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  if (!await crypto.subtle.verify('HMAC', key, bytes(signature), text.encode(message))) denied();
  const headers: Record<string, string> = { 'x-voice-nonce': nonce };
  if (grant !== null) headers['x-tabedoki-grant'] = grant;
  return headers;
}

async function readBody(request: Request) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') invalid();
  const reader = request.body?.getReader();
  if (!reader) invalid();
  const raw = new Uint8Array(16 * 1024);
  let length = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return raw.subarray(0, length);
    if (length + value.length > raw.length) {
      await reader.cancel();
      throw new Fault(413, 'invalid_input');
    }
    raw.set(value, length);
    length += value.length;
  }
}

function parse(raw: Uint8Array): Fields {
  try {
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
    if (object(data)) return data;
  } catch { /* do not echo the request */ }
  invalid();
}

const fields: Record<string, string[]> = {
  category: ['eggs-dairy', 'produce', 'meat-fish', 'soy', 'staples', 'retort-canned', 'condiments', 'other'],
  place: ['chilled', 'frozen', 'pantry'],
  unit: ['item', 'piece', 'pack', 'bag', 'bottle'],
  consumption: ['eat', 'use', 'drink'],
  kind: ['best-before', 'use-by'],
};
function validItems(items: unknown) {
  return Array.isArray(items) && items.length >= 1 && items.length <= 20 && items.every(item => {
    if (!object(item) || !only(item, ['name', 'quantity', 'deadline', 'trackingMode', ...Object.keys(fields)])) return false;
    const { name, quantity, deadline, trackingMode } = item;
    if (typeof name !== 'string' || !name || name !== name.trim() || name.length > 80 || /\p{Cc}/u.test(name)
      || typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 1 || quantity > 999
      || typeof deadline !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(deadline)
      || !Number.isFinite(Date.parse(deadline)) || new Date(deadline).toISOString().slice(0,10) !== deadline
      || (trackingMode !== undefined && trackingMode !== 'count' && trackingMode !== 'volume')) return false;
    return Object.entries(fields).every(([key, options]) => {
      const value = item[key];
      return typeof value === 'string' && options.includes(value);
    });
  });
}

async function rpc(config: Config, send: Transport, headers: Record<string, string>, name: string, args: Fields) {
  const result = await send(config.supabase + '/rest/v1/rpc/voice_' + name, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { apikey: config.publishableKey, 'x-tabedoki-edge-proof': config.proof,
      'content-type': 'application/json', ...headers },
    body: JSON.stringify(args),
  });
  const value = await result.json();
  if (!result.ok) {
    const code = value?.message;
    if ([400, 401, 403, 409, 410, 429].includes(result.status)
      && value?.code === 'PT' + result.status && typeof code === 'string' && Object.hasOwn(messages, code)) {
      throw new Fault(result.status, code as keyof typeof messages);
    }
    unavailable();
  }
  if (!object(value)) unavailable();
  return value;
}

async function manage(config: Config, send: Transport, request: Request, path: string) {
  if (['x-voice-nonce', 'x-voice-signature', 'x-voice-timestamp', 'x-tabedoki-grant']
    .some(h => request.headers.has(h))) denied();
  const headers = { authorization: await googleAuth(request, config, send) };
  if (path === '/connection') {
    const r = await rpc(config, send, headers, 'connection', {});
    if (typeof r.connected !== 'boolean' || (r.connected && (!timestamp(r.connected_at) || !timestamp(r.expires_at)))) unavailable();
    return { enabled: true, connected: r.connected, connectedAt: r.connected ? r.connected_at : null,
      expiresAt: r.connected ? r.expires_at : null };
  }
  const body = parse(await readBody(request));
  if (path === '/connection/revoke') {
    if (!only(body, [])) invalid();
    const r = await rpc(config, send, headers, 'revoke', {});
    if (typeof r.revoked !== 'boolean') unavailable();
    return { revoked: r.revoked };
  }
  if (!only(body, ['challenge','state']) || !isHex(body.challenge) || !isHex(body.state)) invalid();
  const r = await rpc(config, send, headers, 'authorize', { p_challenge: body.challenge });
  if (!isHex(r.code) || !timestamp(r.expires_at)) unavailable();
  return { code: r.code, expiresAt: r.expires_at, state: body.state };
}

async function machine(config: Config, send: Transport, request: Request, path: string, draftId?: string) {
  const raw = await readBody(request);
  const headers = await signedHeaders(request, config, path, raw);
  const body = parse(raw);
  if (path === '/pairing/exchange') {
    if (!only(body, ['code','verifier']) || !isHex(body.code) || !isHex(body.verifier)) invalid();
    const r = await rpc(config, send, headers, 'exchange', { p_code: body.code, p_verifier: body.verifier });
    if (!isUuid(r.grant_id) || !isHex(r.token) || !timestamp(r.expires_at)) unavailable();
    return { grantId: r.grant_id, token: r.token, expiresAt: r.expires_at };
  }
  if (path === '/drafts') {
    if (!only(body, ['requestId', 'items']) || !isUuid(body.requestId) || !validItems(body.items)) invalid();
    const r = await rpc(config, send, headers, 'create_draft', { p_request_id: body.requestId, p_items: body.items });
    if (!isUuid(r.draft_id) || !timestamp(r.expires_at) || !validItems(r.items)) unavailable();
    return { draftId: r.draft_id, expiresAt: r.expires_at, items: r.items };
  }
  if (!isUuid(draftId)) invalid();
  if (path.endsWith('/recover')) {
    if (!only(body, ['requestId']) || !isUuid(body.requestId)) invalid();
    const pending = await rpc(config, send, headers, 'recover_draft', {
      p_draft_id: draftId, p_request_id: body.requestId,
    });
    if (pending.draft_id !== draftId || pending.request_id !== body.requestId
      || !timestamp(pending.expires_at) || !validItems(pending.items)) unavailable();
    if (Date.parse(pending.expires_at as string) <= Date.now()) throw new Fault(410, 'expired');
    return { draftId, requestId: body.requestId, expiresAt: pending.expires_at, items: pending.items };
  }
  if (!path.endsWith('/commit') || !only(body, [])) invalid();
  const r = await rpc(config, send, headers, 'commit_draft', { p_draft_id: draftId });
  if (!isUuid(r.receipt_id) || !isUuid(r.request_id) || typeof r.count !== 'number' || !Number.isInteger(r.count)
    || r.count < 1 || r.count > 20 || typeof r.revision !== 'number' || !Number.isSafeInteger(r.revision)
    || r.revision < 1 || typeof r.replayed !== 'boolean' || typeof r.reminder_updated !== 'boolean') unavailable();
  return { receiptId: r.receipt_id, requestId: r.request_id, count: r.count, revision: r.revision,
    replayed: r.replayed, reminderUpdated: r.reminder_updated };
}

export function createVoiceHandler(env: Env, send: Transport) {
  const config = configuration(env);
  return async (request: Request) => {
    const headers = new Headers({ 'Cache-Control': 'no-store', 'Vary': 'Origin', 'X-Content-Type-Options': 'nosniff' });
    try {
      const url = new URL(request.url);
      const path = url.pathname.match(/^\/(?:functions\/v1\/)?voice-registration(\/.*)$/)?.[1] ?? '';
      const browser = ['/connection', '/connection/revoke', '/pairing/authorize'].includes(path);
      const draftId = path.match(/^\/drafts\/([^/]+)\/(?:commit|recover)$/)?.[1];
      if (url.search || (!browser && !['/pairing/exchange', '/drafts'].includes(path) && !isUuid(draftId))) {
        throw new Fault(404, 'invalid_input');
      }
      if (!config) throw new Fault(503, 'disabled');
      if (browser) {
        if (request.headers.get('origin') !== config.origin) throw new Fault(403, 'forbidden');
        headers.set('Access-Control-Allow-Origin', config.origin);
        headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        headers.set('Access-Control-Allow-Headers', 'authorization, apikey, content-type, x-client-info');
        if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
      }
      if (request.method !== (path === '/connection' ? 'GET' : 'POST')) throw new Fault(405, 'invalid_input');
      const result = browser ? await manage(config, send, request, path) : await machine(config, send, request, path, draftId);
      return Response.json(result, { headers });
    } catch (error) {
      const fault = error instanceof Fault ? error : new Fault(503, 'unavailable');
      return Response.json({ error: { code: fault.code, message: fault.message } }, { status: fault.status, headers });
    }
  };
}
