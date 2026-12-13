import { config, crypt, edge, hash, isHex, random, uuid } from './edge.mjs';
import { page } from './pairing-page.mjs';
import { rpc } from './tools.mjs';

const headers = {'cache-control':'no-store', 'referrer-policy':'no-referrer',
  'x-content-type-options':'nosniff', 'x-frame-options':'DENY'};
const fail = status => new Response('連携できません。本人の非公開サイトにログインして、たべどきからやり直してください。', {status, headers});
const json = data => Response.json(data, {headers});

async function read(req) {
  if (req.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json' || !req.body) return;
  const reader = req.body.getReader();
  const bytes = new Uint8Array(20 * 1024);
  let n = 0;
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    if (n + value.length > bytes.length) { await reader.cancel(); return; }
    bytes.set(value, n);
    n += value.length;
  }
  try { return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,n))); }
  catch { return; }
}

async function pair(cfg, data, start) {
  if (!isHex(data?.state) || !isHex(data.browser) || Object.keys(data).length !== (start ? 2 : 3)
    || (!start && !isHex(data.code))) return fail(400);
  const stateHash = await hash(data.state), browserHash = await hash(data.browser);
  const purpose = 'verifier:' + stateHash + ':' + browserHash + ':';
  if (start) {
    const verifier = random(), generation = random();
    const expiry = Date.now() + 300000;
    const sealed = await crypt(cfg, purpose + generation + expiry, verifier);
    // Only a valid callback switches accepted_generation. Visiting or abandoning setup keeps the old target.
    await cfg.db.prepare(`INSERT INTO voice_pairings(owner,generation,state_hash,browser_hash,verifier_sealed,expires_at)
      VALUES (?,?,?,?,?,?) ON CONFLICT(owner) DO UPDATE SET generation=excluded.generation,
      state_hash=excluded.state_hash,browser_hash=excluded.browser_hash,verifier_sealed=excluded.verifier_sealed,
      expires_at=excluded.expires_at,claimed=0`)
      .bind(cfg.subject, generation, stateHash, browserHash, sealed, expiry).run();
    return json({location:cfg.app + '/#voice_challenge=' + await hash(verifier) + '&state=' + data.state});
  }
  // Atomic consumption: concurrent callbacks, including network retries, cannot exchange twice.
  const pending = await cfg.db.prepare(
    'UPDATE voice_pairings SET claimed=1,accepted_generation=generation WHERE owner=? AND state_hash=? AND browser_hash=? AND claimed=0 AND expires_at>? RETURNING generation,verifier_sealed,expires_at'
  ).bind(cfg.subject, stateHash, browserHash, Date.now()).first();
  if (!pending) return fail(403);
  const verifier = await crypt(cfg, purpose + pending.generation + pending.expires_at, pending.verifier_sealed, true);
  const grant = await edge(cfg, '/pairing/exchange', {code:data.code, verifier});
  const expiry = Date.parse(grant.expiresAt);
  if (!uuid(grant.grantId) || !isHex(grant.token) || !(expiry > Date.now())) return fail(502);
  // No transaction spans HTTP. Validate the generation and replace the grant in ONE database statement.
  // An older tab completing after a new start must not switch the destination, even on a lost acknowledgement.
  const sealed = await crypt(cfg, 'token:' + pending.generation + expiry, grant.token);
  const saved = await cfg.db.prepare(`INSERT OR REPLACE INTO voice_grants(owner,generation,token_sealed,expires_at)
    SELECT owner,generation,?,? FROM voice_pairings WHERE owner=? AND generation=? AND claimed=1 AND expires_at>?
    RETURNING owner`).bind(sealed, expiry, cfg.subject, pending.generation, Date.now()).first();
  if (!saved) return fail(409);
  return json({linked:true});
}

export function createWorker(mode, send) {
  return {async fetch(req, env) {
    try {
      const cfg = config(env, mode);
      if (!cfg) return fail(503);
      const url = new URL(req.url);
      if (url.origin !== cfg.site || url.search || req.headers.get('oai-authenticated-user-id') !== cfg.owner) return fail(403);
      const route = url.pathname;
      const pairing = route === '/pairing/start' || route === '/pairing/complete';
      if (route === '/' && req.method === 'GET') return page(cfg.app, random(16), headers);
      if (!pairing && route !== '/mcp') return fail(404);
      if (pairing && req.method === 'GET') return page(cfg.app, random(16), headers);
      if (req.method !== 'POST') return fail(405);
      if (pairing ? req.headers.get('origin') !== cfg.site :
          (req.headers.has('origin') || req.headers.has('sec-fetch-site'))) return fail(403);
      const body = await read(req);
      if (!body) return fail(400);
      cfg.subject = await hash(JSON.stringify([cfg.mode, cfg.site, cfg.app, cfg.api, cfg.owner]));
      cfg.send = send;
      if (pairing) return await pair(cfg, body, route === '/pairing/start');
      return json(await rpc(cfg, body));
    } catch { return fail(503); }
  }};
}

// No mock fallback and no hardcoded destination in the hosted entry point.
export default createWorker('live', (url, init) => fetch(url, init));
