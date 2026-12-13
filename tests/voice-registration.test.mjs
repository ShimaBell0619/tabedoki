import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createVoiceHandler } from '../supabase/functions/voice-registration/handler.ts';

// No hosted API, OAuth sign-in or database credentials. Even the happy path uses an injected transport.
const url = 'https://example.invalid/functions/v1/voice-registration';
const origin = 'https://app.invalid';
const auth = 'Bearer synthetic.fake.token';
const apikey = 'sb_publishable_test';
const hex = () => randomBytes(32).toString('hex');
const sha = raw => createHash('sha256').update(raw).digest('hex');
const secret = hex();
const proof = hex();
const grant = hex();
const reqId = randomUUID();
const draft = randomUUID();
const expires = '2027-01-01T10:00:00.111+00:00';
const milk = { name: '牛乳', quantity: 1, unit: 'pack', category: 'eggs-dairy', consumption: 'drink',
  kind: 'best-before', deadline: '2026-12-21', place: 'chilled' };
const tofu = { name: '豆腐', quantity: 1, unit: 'piece', category: 'soy', consumption: 'eat',
  kind: 'use-by', deadline: '2026-12-17', place: 'chilled' };
const batch = { requestId: reqId, items: [milk, tofu] };
const settings = {
  VOICE_ENABLED: 'true', VOICE_APP_ORIGIN: origin, VOICE_SITE_SECRET: secret, VOICE_EDGE_PROOF: proof,
  SUPABASE_URL: 'https://db.invalid', SUPABASE_PUBLISHABLE_KEYS: JSON.stringify({ default: apikey }),
};
const user = { id: randomUUID(), app_metadata: { provider: 'google' } };

function harness(reply = {}, config = {}, profile = user) {
  const calls = [];
  const env = { ...settings, ...config };
  const run = createVoiceHandler(name => env[name], async (target, init) => {
    calls.push({ target, ...init });
    if (target === settings.SUPABASE_URL + '/auth/v1/user') {
      return profile instanceof Response ? profile : Response.json(profile);
    }
    if (reply instanceof Error) throw reply;
    return reply instanceof Response ? reply : Response.json(reply);
  });
  return { run, calls };
}
function browser(path, data, headers = {}) {
  return new Request(url + path, {
    method: data ? 'POST' : 'GET',
    headers: { authorization: auth, origin, apikey, 'content-type': 'application/json', ...headers },
    body: data ? JSON.stringify(data) : undefined,
  });
}
function signed(path, data, options = {}) {
  const raw = typeof data === 'string' ? data : JSON.stringify(data);
  const time = options.time ?? String(Math.floor(Date.now() / 1000));
  const nonce = options.nonce ?? randomBytes(16).toString('hex');
  const token = options.grant ?? (path === '/pairing/exchange' ? '' : grant);
  const material = ['v1', 'POST', path, time, nonce, token, sha(raw)].join('\n');
  const signature = createHmac('sha256', Buffer.from(secret, 'hex')).update(material).digest('hex');
  const headers = { apikey, 'content-type': 'application/json', 'x-voice-timestamp': time,
    'x-voice-nonce': nonce, 'x-voice-signature': signature, ...(token && { 'x-tabedoki-grant': token }) };
  return new Request(url + path, { method: 'POST', headers, body: raw });
}
async function check(response, status, code) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  if (status === 204) return;
  const result = await response.json();
  if (code) assert.equal(result.error.code, code);
  return result;
}

test('音声API: 明示的な有効化・HTTPS・独立した鍵がそろわなければ外部に接続しない', async () => {
  for (const config of [{ VOICE_ENABLED: undefined }, { VOICE_ENABLED: 'false' }, { VOICE_APP_ORIGIN: '*' },
    { VOICE_SITE_SECRET: proof }, { VOICE_EDGE_PROOF: '' }, { SUPABASE_PUBLISHABLE_KEYS: '{}' },
    { SUPABASE_PUBLISHABLE_KEYS: '{"default":"sb_secret_not-allowed"}' }, { SUPABASE_URL: 'http://db.invalid' }]) {
    const { run, calls } = harness({}, config);
    await check(await run(signed('/drafts', batch)), 503, 'disabled');
    await check(await run(browser('/connection')), 503, 'disabled');
    assert.equal(calls.length, 0);
  }
});

test('音声API: 設定画面への CORS は指定された単一 origin のみ、Site 署名は管理操作に使えない', async () => {
  const { run, calls } = harness();
  const preflight = await run(new Request(url + '/connection', { method: 'OPTIONS', headers: { origin } }));
  await check(preflight, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
  for (const wrong of ['null', origin + '.example', 'http://app.invalid']) {
    const response = await run(browser('/connection', null, { origin: wrong }));
    await check(response, 403, 'forbidden');
    assert.equal(response.headers.has('access-control-allow-origin'), false);
  }
  await check(await run(signed('/connection/revoke', {})), 403, 'forbidden');
  await check(await run(browser('/connection', null, { 'x-tabedoki-grant': grant })), 401, 'unauthorized');
  await check(await run(browser('/connection', null, { authorization: 'Bearer ' + apikey })), 401, 'unauthorized');
  assert.equal(calls.length, 0);
});

test('音声API: Supabase Auth で拒否・匿名・Google連携なしならDBに進まない', async () => {
  for (const [profile, status] of [[new Response(null, { status: 401 }), 401],
    [{ ...user, is_anonymous: true }, 403], [{ id: user.id, user_metadata: { provider: 'google' } }, 403],
    [{ ...user, app_metadata: { provider: 'email' } }, 403], [new Response(null, {status: 500}), 503]]) {
    const { run, calls } = harness({}, {}, profile);
    await check(await run(browser('/connection')), status);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].target, 'https://db.invalid/auth/v1/user');
    assert.deepEqual(calls[0].headers, { apikey, authorization: auth });
  }
});

test('音声API: 連携状態と解除は本人JWTのみ。応答に内部情報を出さない', async () => {
  for (const [path, rpc, body, db, expected] of [
    ['/connection', 'connection', null, { connected: false }, { enabled: true, connected: false, connectedAt: null, expiresAt: null }],
    ['/connection', 'connection', null, { connected: true, connected_at: expires, expires_at: expires },
      { enabled: true, connected: true, connectedAt: expires, expiresAt: expires }],
    ['/connection/revoke', 'revoke', {}, { revoked: true }, { revoked: true }],
  ]) {
    const { run, calls } = harness({ ...db, token: grant, user_id: user.id });
    assert.deepEqual(await check(await run(browser(path, body)), 200), expected);
    assert.equal(calls[1].target, 'https://db.invalid/rest/v1/rpc/voice_' + rpc);
    assert.deepEqual(JSON.parse(calls[1].body), {});
    assert.equal(calls[1].headers.authorization, auth);
    assert.equal(calls[1].headers['x-tabedoki-edge-proof'], proof);
    assert.equal(calls[1].redirect, 'error');
  }
});

test('音声API: 認可時はstateを維持、DBへはchallengeだけを渡す', async () => {
  const challenge = sha(hex()), state = hex(), code = hex();
  const { run, calls } = harness({ code, expires_at: expires });
  const data = await check(await run(browser('/pairing/authorize', { challenge, state })), 200);
  assert.deepEqual(data, { code, state, expiresAt: expires });
  assert.equal(calls[1].target, 'https://db.invalid/rest/v1/rpc/voice_authorize');
  assert.deepEqual(JSON.parse(calls[1].body), { p_challenge: challenge });
  for (const bad of [{ state }, { challenge, state, user_id: user.id }, { challenge, state: 'wrong' }]) {
    await check(await run(browser('/pairing/authorize', bad)), 400);
  }
  await check(await run(browser('/connection/revoke', { user_id: user.id })), 400);
  assert.equal(calls.filter(c => c.method === 'POST').length, 1);
});

test('音声API: Siteだけが一度限りのコードを交換。署名はDBにもブラウザにも渡さない', async () => {
  const code = hex(), verifier = hex(), grantId = randomUUID();
  const { run, calls } = harness({ grant_id: grantId, token: grant, expires_at: expires });
  const request = signed('/pairing/exchange', { code, verifier });
  const response = await run(request);
  assert.equal(response.headers.has('access-control-allow-origin'), false);
  assert.deepEqual(await check(response, 200), { grantId, token: grant, expiresAt: expires });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].target, 'https://db.invalid/rest/v1/rpc/voice_exchange');
  assert.deepEqual(JSON.parse(calls[0].body), { p_code: code, p_verifier: verifier });
  assert.deepEqual(calls[0].headers, { apikey, 'content-type': 'application/json',
    'x-tabedoki-edge-proof': proof, 'x-voice-nonce': request.headers.get('x-voice-nonce') });
  await check(await run(signed('/pairing/exchange', { code, verifier }, { grant })), 401);
  assert.equal(calls.length, 1);
});

test('音声API: 2品の一括下書き。JSON本文・nonce・委任だけを対応するRPCへ渡す', async () => {
  const { run, calls } = harness({ draft_id: draft, items: batch.items, expires_at: expires });
  const req = signed('/drafts', batch);
  const result = await check(await run(req), 200);
  assert.deepEqual(result, { draftId: draft, items: batch.items, expiresAt: expires });
  assert.equal(calls[0].target, 'https://db.invalid/rest/v1/rpc/voice_create_draft');
  assert.equal(calls[0].headers['x-tabedoki-grant'], grant);
  assert.equal(calls[0].headers['x-voice-nonce'], req.headers.get('x-voice-nonce'));
  assert.deepEqual(JSON.parse(calls[0].body), { p_request_id: reqId, p_items: batch.items });
});

test('音声API: Siteの署名は期限・nonce・パス・委任・生の本文に束縛しブラウザからの呼出は拒否', async () => {
  const { run, calls } = harness();
  for (const [key, value] of [['x-voice-nonce', hex().slice(0,32)], ['x-tabedoki-grant', hex()],
    ['x-voice-signature', hex()], ['origin', origin], ['authorization', auth]]) {
    const request = signed('/drafts', batch);
    request.headers.set(key, value);
    await check(await run(request), 401);
  }
  for (const options of [{ time: '1000000000' }, { time: '9999999999' }, { nonce: 'short' }, { grant: '' }]) {
    await check(await run(signed('/drafts', batch, options)), 401);
  }
  const { headers } = signed('/drafts', batch);
  for (const [path, body] of [['/drafts', JSON.stringify(batch) + ' '], ['/drafts/' + draft + '/commit', JSON.stringify(batch)]]) {
    await check(await run(new Request(url + path, { method: 'POST', headers, body })), 401);
  }
  assert.equal(calls.length, 0);
});

test('音声API: 不明なフィールド、入力不備、上限超過時は一部だけ保存しない', async () => {
  const { run, calls } = harness();
  for (const item of [{ name: ' ' }, { name: 'A'.repeat(81) }, { quantity: 0 }, { quantity: 1.5 }, { quantity: 1000 },
    { deadline: '2026-02-29' }, { deadline: '明日' }, { kind: 'unknown' }, { id: reqId }, { initialQuantity: 2 },
    { status: 'used' }, { unit: '丁' }, { trackingMode: null }, { category: ['soy'] }, { place: 'cellar' }]) {
    await check(await run(signed('/drafts', { ...batch, items: [milk, { ...tofu, ...item }] })), 400);
  }
  for (const invalid of [null, [], '{', { ...batch, user_id: user.id }, { ...batch, items: [] },
    { ...batch, items: Array(21).fill(milk) }, { ...batch, requestId: 'abc' }]) {
    await check(await run(signed('/drafts', invalid)), 400);
  }
  await check(await run(signed('/drafts', 'a'.repeat(16 * 1024 + 1))), 413);
  await check(await run(signed('/drafts/' + draft + '/commit', { items: [milk] })), 400);
  assert.equal(calls.length, 0);
});

test('音声API: 確定は下書きIDだけで行い、DBの確認済み受付結果以外で成功としない', async () => {
  const receipt = randomUUID(), path = '/drafts/' + draft + '/commit';
  const db = { receipt_id: receipt, request_id: reqId, count: 2, revision: 5, replayed: true, reminder_updated: false };
  const { run, calls } = harness({ ...db, token: grant });
  assert.deepEqual(await check(await run(signed(path, {})), 200), {
    receiptId: receipt, requestId: reqId, count: 2, revision: 5, replayed: true, reminderUpdated: false });
  assert.equal(calls[0].target, 'https://db.invalid/rest/v1/rpc/voice_commit_draft');
  assert.deepEqual(JSON.parse(calls[0].body), { p_draft_id: draft });
  for (const reply of [{}, { ...db, receipt_id: '' }, { ...db, count: 0 }, new Error(proof),
    new Response(JSON.stringify({ message: grant }), { status: 500 })]) {
    const result = await check(await harness(reply).run(signed(path, {})), 503, 'unavailable');
    assert.equal(result.error.message.includes(proof), false);
    assert.equal(result.error.message.includes(grant), false);
  }
});

test('音声API: 失効・競合・nonce再使用時は自動再試行せず既知のエラーだけ返す', async () => {
  for (const [status, reason] of [[401,'unauthorized'],[403,'forbidden'],[409,'nonce_reused'],[409,'possible_duplicate'],[409,'superseded'],
    [409,'revision_conflict'],[410,'expired']]) {
    const { run, calls } = harness(Response.json({ code: 'PT'+status, message: reason, details: grant }, {status}));
    const result = await check(await run(signed('/drafts/' + draft + '/commit', {})), status, reason);
    assert.equal(calls.length, 1);
    assert.equal(JSON.stringify(result).includes(grant), false);
  }
});

test('音声API: 許可したパス・HTTPメソッド以外の読み書きなし', async () => {
  const { run, calls } = harness();
  for (const path of ['/inventory', '/connection?user_id=x', '/drafts/a/commit', '/drafts/'+draft+'/delete']) {
    await check(await run(browser(path)), 404);
  }
  await check(await run(browser('/drafts')), 405);
  await check(await run(browser('/connection', {})), 405);
  assert.equal(calls.length, 0);
});

test('音声API: 署名した下書きIDと依頼IDの組だけを再表示し、確定処理を呼ばない', async () => {
  const path = '/drafts/' + draft + '/recover';
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const db = { draft_id: draft, request_id: reqId, expires_at: expiresAt, items: batch.items };
  const { run, calls } = harness({ ...db, internal: grant });
  const result = await check(await run(signed(path, { requestId: reqId })), 200);
  assert.deepEqual(result, { draftId: draft, requestId: reqId, expiresAt, items: batch.items });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].target, 'https://db.invalid/rest/v1/rpc/voice_recover_draft');
  assert.deepEqual(JSON.parse(calls[0].body), { p_draft_id: draft, p_request_id: reqId });
  for (const bad of [{ draft_id: randomUUID() }, { request_id: randomUUID() }, { items: [] },
    { expires_at: 'bad' }, { items: [{ ...milk, extra: grant }] }]) {
    await check(await harness({ ...db, ...bad }).run(signed(path, { requestId: reqId })), 503, 'unavailable');
  }
  const past = harness({ ...db, expires_at: new Date(0).toISOString() });
  await check(await past.run(signed(path, { requestId: reqId })), 410, 'expired');
});

test('音声API: 依頼IDの省略・余計な項目・署名の流用・ブラウザ操作をDBの前で拒否', async () => {
  const path = '/drafts/' + draft + '/recover';
  const { run, calls } = harness();
  for (const body of [{}, { requestId: 'bad' }, { requestId: reqId, items: [] }, { requestId: reqId, userId: user.id }]) {
    await check(await run(signed(path, body)), 400, 'invalid_input');
  }
  await check(await run(browser(path)), 405);
  await check(await run(signed(path, { requestId: reqId }, { grant: '' })), 401, 'unauthorized');
  await check(await run(signed(path, { requestId: reqId }, { time: '1700000000' })), 401, 'unauthorized');
  const original = signed(path, { requestId: reqId });
  const wrongPath = new Request(url + '/drafts/' + draft + '/commit', {
    method: 'POST', headers: original.headers, body: await original.text(),
  });
  await check(await run(wrongPath), 401, 'unauthorized');
  const cross = signed(path, { requestId: reqId });
  cross.headers.set('origin', origin);
  await check(await run(cross), 401, 'unauthorized');
  assert.equal(calls.length, 0);
});
