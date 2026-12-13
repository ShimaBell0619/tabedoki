import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import live, { createWorker } from './worker.mjs';
import { createVoiceHandler } from '../../supabase/functions/voice-registration/handler.ts';

const hex = () => randomBytes(32).toString('hex');
const id = 'owner-local', app = 'https://app.invalid', site = 'https://owner.invalid', api = 'https://db.invalid';
const milk = {name:'牛乳', quantity:1, unit:'bottle', kind:'best-before', deadline:'2027-01-10',
  category:'eggs-dairy', place:'chilled', consumption:'drink'};
const tofu = {name:'豆腐', quantity:2, unit:'pack', kind:'use-by', deadline:'2027-01-06',
  category:'soy', place:'chilled', consumption:'eat',trackingMode:'count'};
const batch = {items:[milk,tofu]};
const prep = 'prepare_food_registration', save = 'commit_food_registration';
const start = '/pairing/start', finish = '/pairing/complete';
const expiry = () => new Date(Date.now()+300000).toISOString();
const schema = readFileSync(new URL('./drizzle/0000_voice_pairing.sql', import.meta.url), 'utf8');

function fixture(t) {
  t.mock.method(globalThis, 'fetch', () => assert.fail('No real egress permitted'));
  const db = new DatabaseSync(':memory:');
  t.after(() => { assert.equal(globalThis.fetch.mock.callCount(),0); db.close(); });
  db.exec(schema);
  const DB = {prepare(sql) {
    const stmt = db.prepare(sql);
    return {bind(...args) {return {run:async()=>stmt.run(...args),first:async()=>stmt.get(...args)}}};
  }};
  const env = {DB, VOICE_ENABLED:'true', VOICE_RUNTIME:'test', TEST_SITE_ORIGIN:site, TEST_APP_ORIGIN:app,
    TEST_SITE_OWNER_ID:id, TEST_SUPABASE_URL:api, TEST_VOICE_SITE_SECRET:hex(), TEST_VOICE_STORAGE_KEY:hex(),
    TEST_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_synthetic'};
  const edge = {SUPABASE_URL:api, VOICE_ENABLED:'true',VOICE_APP_ORIGIN:app, VOICE_SITE_SECRET:env.TEST_VOICE_SITE_SECRET,
    VOICE_EDGE_PROOF:hex(), SUPABASE_PUBLISHABLE_KEYS:JSON.stringify({default:env.TEST_SUPABASE_PUBLISHABLE_KEY})};
  const token = hex(), state = hex(), browser = hex(), code = hex(), receipt = randomUUID();
  const calls = [], signed = [];
  const f = {env, db, calls, signed, token, data:{state,browser},complete:{state,browser,code}};
  let latest, committed = false;
  const handler = createVoiceHandler(k => edge[k], async (url, init) => {
    const data = JSON.parse(init.body);
    const path = url.replace(api + '/rest/v1/rpc/voice_', '');
    calls.push({path,data,headers:init.headers});
    if (f.error) return Response.json({code:'PT409',message:f.error, details:token},{status:409});
    if (path === 'exchange' && f.exchange) return f.exchange(data);
    if (path === 'exchange') return Response.json({grant_id:randomUUID(),token,expires_at:expiry()});
    if (path === 'create_draft') {
      latest = {id:randomUUID(),request:data.p_request_id,items:data.p_items};
      const prepared = Response.json({draft_id:latest.id,expires_at:expiry(),items:latest.items});
      if (f.onDraft) await f.onDraft();
      return prepared;
    }
    if (path !== 'commit_draft' || latest.id !== data.p_draft_id) throw new Error();
    const replayed = committed;
    committed = true;
    if (f.timeout) throw new Error(token);
    return Response.json({receipt_id:receipt, request_id:f.wrong ? randomUUID() : latest.request, count:latest.items.length,
      revision:8, replayed, reminder_updated:false, privateValue:token});
  });
  const mock = createWorker('test', async (url, init) => {
    signed.push({url,...init});
    return handler(new Request(url, init));
  });
  f.request = (path, data, opts={}) => {
    const headers = {'content-type':'application/json'};
    if (opts.owner !== null) headers['oai-authenticated-user-id'] = opts.owner ?? id;
    if (opts.origin || (opts.origin !== null && path.startsWith('/pairing/') && data)) headers.origin = opts.origin || site;
    return new Request((opts.host || site) + path, {method:data ? 'POST' : 'GET', headers,
      body:data ? JSON.stringify(data) : undefined});
  };
  f.send = (path, data, opts) => mock.fetch(f.request(path,data,opts),env);
  f.rpc = async (method,params) => (await f.send('/mcp',{id:1,jsonrpc:'2.0',method,params})).json();
  f.call = async (name,args) => (await f.rpc('tools/call',{name,arguments:args})).result;
  f.link = async () => {
    assert.equal((await f.send(start, f.data)).status,200);
    assert.equal((await f.send(finish, f.complete)).status,200);
  };
  return f;
}
const payload = r => {assert.equal(r.isError,undefined);return JSON.parse(r.content[0].text)};
test('公開入口は既定無効。固定URL・環境・鍵・本人・ブラウザ起点を分離する', async t => {
  const f = fixture(t), req = f.request(start, f.data);
  assert.equal((await live.fetch(req,f.env)).status,503);
  for (const patch of [{VOICE_ENABLED:undefined},{VOICE_RUNTIME:'live'},{TEST_SITE_OWNER_ID:''},
    {TEST_SUPABASE_URL:'https://outside.example'},{TEST_VOICE_STORAGE_KEY:f.env.TEST_VOICE_SITE_SECRET},
    {TEST_APP_ORIGIN:app+'/redirect'},{TEST_SITE_ORIGIN:'https://owner.invalid@other.invalid'}]) {
    const w = createWorker('test', globalThis.fetch);
    assert.equal((await w.fetch(req,{...f.env,...patch})).status,503);
  }
  for (const bad of [{owner:null},{owner:'other'},{host:'https://rogue.invalid'},{origin:app},{origin:null}]) {
    assert.equal((await f.send(start, f.data,bad)).status,403);
  }
  for (const bad of [{owner:null},{owner:'other'},{origin:site}]) assert.equal((await f.send('/mcp',{},bad)).status,403);
  assert.equal((await f.send(start+'?state=extra',f.data)).status,403);
  assert.equal((await f.send(start,{...f.data,returnTo:app})).status,400);
  assert.equal(f.signed.length,0);
});

test('同じstate・同じタブ・同じ所有者での一度限りの引換。保存値と戻り値に秘密なし', async t => {
  const f = fixture(t);
  const startRes = await f.send(start,f.data);
  const link = (await startRes.json()).location;
  assert.equal(new URL(link).origin,app);
  const params = new URLSearchParams(new URL(link).hash.slice(1));
  assert.equal(params.get('state'),f.data.state);
  const pending = f.db.prepare('SELECT * FROM voice_pairings').get();
  assert.ok(pending.expires_at > Date.now()+290000 && pending.expires_at <= Date.now()+300000);
  for (const patch of [{state:hex()}, {browser:hex()}]) assert.equal((await f.send(finish,{...f.complete,...patch})).status,403);
  assert.equal((await f.send(finish,f.complete,{owner:'somebody-else'})).status,403);
  assert.equal(f.signed.length,0);
  const both = await Promise.all([f.send(finish,f.complete), f.send(finish,f.complete)]);
  assert.deepEqual(both.map(r=>r.status).sort(), [200,403]);
  assert.deepEqual(await both.find(r=>r.ok).json(),{linked:true});
  assert.equal(f.calls.length,1);
  const {p_verifier,p_code} = f.calls[0].data;
  assert.equal(p_code, f.complete.code);
  assert.equal(createHash('sha256').update(p_verifier).digest('hex'),params.get('voice_challenge'));
  const disk = JSON.stringify([pending, f.db.prepare('SELECT * FROM voice_grants').get()]);
  for (const v of [f.token,p_verifier,p_code,f.data.browser,f.data.state,f.env.TEST_VOICE_SITE_SECRET]) assert.ok(!disk.includes(v));
  assert.ok(!link.includes(p_verifier));
  assert.equal(f.signed[0].headers['x-tabedoki-grant'],undefined);
});

test('期限切れ・差替え・暗号文改変・別環境の権限は使用しない',async t=>{
  const f = fixture(t);
  await f.send(start,f.data);
  f.db.exec('UPDATE voice_pairings SET expires_at=1');
  assert.equal((await f.send(finish,f.complete)).status,403);
  await f.send(start,f.data);
  await f.send(start,{state:hex(),browser:hex()});
  assert.equal((await f.send(finish,f.complete)).status,403);
  assert.equal(f.signed.length,0);
  await f.link();
  f.env.TEST_APP_ORIGIN = 'https://other.invalid';
  assert.equal((await f.call(prep,batch)).isError,true);
  f.env.TEST_APP_ORIGIN = app;
  f.db.exec("UPDATE voice_grants SET token_sealed='0000'");
  assert.equal((await f.call(prep,batch)).isError,true);
  assert.equal(f.signed.length,1);
});

test('MCPは下書きと確定だけ。署名を#90の実ハンドラーで検証し、食品の上書き・偽の承認を拒否',async t=>{
  const f = fixture(t);
  assert.deepEqual((await f.rpc('server/discover')).result.supportedVersions,['2026-07-28']);
  assert.deepEqual((await f.rpc('tools/list')).result.tools.map(x=>x.name),[prep,save]);
  assert.equal((await (await f.send('/mcp',[{}])).json()).error.code,-32600);
  assert.equal((await f.call(prep,batch)).isError,true);
  await f.link();
  for (const bad of [{items:[]},{items:[{...milk,deadline:'明日'}]},{items:[{...milk,initialQuantity:1}]},
    {items:[{...milk,deadline:'2027-02-29'}]},{...batch,userId:'someone-else'}]) assert.equal((await f.call(prep,bad)).isError,true);
  assert.equal((await f.call('add_food',batch)).isError,true);
  assert.equal(f.signed.length,1);
  const draft = payload(await f.call(prep,batch));
  assert.equal(draft.status,'awaiting_confirmation');
  assert.match(draft.next,/別の発話/);
  assert.deepEqual(draft.items,batch.items);
  assert.deepEqual(draft.readback.map(i=>[i.unit,i.kind,i.place]),[['本','賞味期限','冷蔵'],['パック','消費期限','冷蔵']]);
  assert.match((await f.rpc('tools/list')).result.tools[0].description,/Asia\/Tokyo/);
  assert.equal(f.signed.length,2);
  const args = {draftId:draft.draftId};
  for(const input of [{},{...args,approved:true},{...args,items:[tofu]},{draftId:randomUUID()}]) {
    assert.equal((await f.call(save,input)).isError,true);
  }
  assert.equal(f.signed.length,2);
  const result = payload(await f.call(save,args));
  assert.equal(result.status,'committed');
  assert.equal(result.count,2);
  assert.equal(result.replayed,false);
  assert.equal(result.reminderUpdated,false);
  assert.equal(f.signed.at(-1).body,'{}');
  const again = payload(await f.call(save,args));
  assert.equal(again.receiptId,result.receiptId);
  assert.equal(again.replayed,true);
  assert.equal(new Set(f.signed.map(s=>s.headers['x-voice-nonce'])).size,4);
  assert.equal(JSON.stringify([draft,result,again]).includes(f.token),false);
  for (const req of f.signed) {
    assert.equal(new URL(req.url).origin,api);
    assert.equal(req.redirect,'error');
    assert.equal(req.headers.authorization,undefined);
    assert.equal(req.headers.origin,undefined);
  }
});

test('重複・失効・競合を区別し、タイムアウトや異なる受付番号で成功扱いしない',async t=>{
  const f = fixture(t);
  await f.link();
  f.error='possible_duplicate';
  assert.match((await f.call(prep,batch)).content[0].text,/90秒/);
  f.error=null;
  const previous = payload(await f.call(prep,batch));
  const {draftId} = payload(await f.call(prep,{items:[tofu]}));
  assert.equal((await f.call(save,{draftId:previous.draftId})).isError,true);
  f.error='revision_conflict';
  assert.match((await f.call(save,{draftId})).content[0].text,/在庫が変わりました/);
  f.error=null;
  f.timeout=true;
  const unknown = await f.call(save,{draftId});
  assert.ok(unknown.isError && !JSON.stringify(unknown).includes(f.token));
  assert.match(unknown.content[0].text,/不明/);
  f.timeout=false; f.wrong=true;
  assert.equal((await f.call(save,{draftId})).isError,true);
  f.wrong=false;
  assert.equal(payload(await f.call(save,{draftId})).replayed,true);
  assert.equal(f.calls.filter(c=>c.path==='create_draft').length,3);
});

test('ログインでフラグメントが消えたら再開案内。同一タブの模擬DOMで両画面を通し履歴を除去する',async t=>{
  const f = fixture(t);
  const store = new Map(), state = hex();
  const sessionStorage = {getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)};
  async function run(path, hash) {
    const doc = await f.send(path);
    const html = await doc.text();
    assert.equal(doc.headers.get('cache-control'),'no-store');
    assert.match(doc.headers.get('content-security-policy'),/frame-ancestors 'none'/);
    const status = {}, log = [], button = {hidden:true,addEventListener:(type,fn)=>{button.click=fn}};
    const context = {
      sessionStorage, crypto, URLSearchParams,
      document:{querySelector:s=>s==='button'?button:status},location:{pathname:path,hash,replace:url=>log.push(url)},
      history:{replaceState:(a,b,path)=>log.push(path)},
      fetch:async (where,init)=>{log.push('POST');return f.send(where,JSON.parse(init.body))},
    };
    runInNewContext(html.match(/<script nonce="[^"]+">([\s\S]+?)<\/script>/)[1],context);
    if (button.click) {assert.deepEqual(log,[path]); assert.equal(store.size,0); button.click()}
    for(let n=0;n<200 && (button.click ? log.length<3 : !status.textContent);n++) await new Promise(r=>setTimeout(r,2));
    return {log,message:status.textContent};
  }
  const lost = await run(start,'');
  assert.match(lost.message,/同じタブ/);
  assert.deepEqual(lost.log,[start]);
  const opened = await run(start,'#state='+state);
  assert.deepEqual(opened.log.slice(0,2),[start,'POST']);
  assert.ok(opened.log[2].startsWith(app+'/#voice_challenge='));
  const mismatch = await run(finish,'#code='+hex()+'&state='+hex());
  assert.deepEqual(mismatch.log,[finish]);
  const completed = await run(finish,'#code='+hex()+'&state='+state);
  assert.deepEqual(completed.log,[finish,'POST']);
  assert.match(completed.message,/連携しました/);
  assert.equal(store.size,0);
  assert.equal(f.calls.length,1);
});
for (const newerFirst of [false,true]) {
  test('別タブで新しい連携を開始したら旧アカウントを保存しない: ' + (newerFirst ? 'B先着' : 'A先着'), async t=>{
    const f = fixture(t);
    const later = {state:hex(),browser:hex()}, codeB = hex(), tokenB = hex();
    const arrived = Promise.withResolvers(), release = Promise.withResolvers();
    f.exchange = async ({p_code}) => {
      if (p_code === f.complete.code) { arrived.resolve(); await release.promise; }
      return Response.json({grant_id:randomUUID(),token:p_code === codeB ? tokenB : f.token,expires_at:expiry()});
    };
    await f.send(start,f.data);
    const a = f.send(finish,f.complete);
    await arrived.promise;
    assert.equal((await f.send(start,later)).status,200);
    const b = async () => assert.equal((await f.send(finish,{...later,code:codeB})).status,200);
    if (newerFirst) await b();
    release.resolve();
    assert.equal((await a).status,409);
    if (!newerFirst) {
      assert.equal((await f.call(prep,batch)).isError,true);
      await b();
    }
    assert.equal(payload(await f.call(prep,batch)).status,'awaiting_confirmation');
    assert.equal(f.calls.at(-1).headers['x-tabedoki-grant'],tokenB);
    assert.equal(f.calls.filter(c=>c.path==='exchange').length,2);
  });
}

test('新しい連携の応答が失われても旧アカウントで続行せず、同じコードを再交換しない',async t=>{
  const f = fixture(t);
  await f.link();
  const data = {state:hex(),browser:hex()}, complete = {...data,code:hex()};
  f.exchange = () => { throw Error('connection lost'); };
  await f.send(start,data);
  assert.notEqual((await f.send(finish,complete)).status,200);
  assert.equal((await f.send(finish,complete)).status,403);
  assert.equal((await f.call(prep,batch)).isError,true);
  assert.deepEqual(f.calls.map(c=>c.path),['exchange','exchange']);
});

test('本番入口はテスト用設定や異なるホスト、所有者の不一致では通信しない',async t=>{
  const f = fixture(t);
  const settings = {VOICE_ENABLED:'true', VOICE_RUNTIME:'live', DB:f.env.DB,
    LIVE_SITE_ORIGIN:'https://voice-fixture.chatgpt.site', LIVE_SUPABASE_URL:'https://abcdefghijklmnopqrst.supabase.co',
    LIVE_APP_ORIGIN:'https://app.example', LIVE_SITE_OWNER_ID:id, LIVE_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_fixture',
    LIVE_VOICE_STORAGE_KEY:hex(), LIVE_VOICE_SITE_SECRET:hex()};
  for (const bad of [{LIVE_SITE_ORIGIN:site},{LIVE_SITE_ORIGIN:settings.LIVE_SITE_ORIGIN+'.example'},
    {LIVE_SUPABASE_URL:api},{LIVE_SUPABASE_URL:settings.LIVE_SUPABASE_URL+'.example'},
    {LIVE_VOICE_SITE_SECRET:undefined},{LIVE_APP_ORIGIN:settings.LIVE_APP_ORIGIN+'/'}]) {
    const req = f.request(start,f.data,{host:settings.LIVE_SITE_ORIGIN,origin:settings.LIVE_SITE_ORIGIN});
    assert.equal((await live.fetch(req,{...settings,...bad})).status,503);
  }
  assert.equal((await live.fetch(f.request('/',null,{host:settings.LIVE_SITE_ORIGIN,owner:'wrong'}),settings)).status,403);
  assert.equal((await live.fetch(f.request('/',null,{host:settings.LIVE_SITE_ORIGIN}),settings)).status,200);
});

test('開始の閲覧・途中離脱では既存の連携を変えず、正当な引換要求まで旧宛先を維持する',async t=>{
  const f = fixture(t);
  await f.link();
  const was = f.db.prepare('SELECT * FROM voice_pairings').get();
  await f.send(start);
  assert.deepEqual(f.db.prepare('SELECT * FROM voice_pairings').get(),was);
  const data = {state:hex(),browser:hex()};
  await f.send(start,data);
  assert.equal((await f.send(finish,{...data,state:hex(),code:hex()})).status,403);
  assert.equal(payload(await f.call(prep,batch)).status,'awaiting_confirmation');
  assert.equal(f.calls.at(-1).headers['x-tabedoki-grant'],f.token);
});

test('遅い下書きは新しい下書きを置き換えない。リース中は競合を拒否し、期限後も旧応答を無効化',async t=>{
  const f = fixture(t);
  await f.link();
  const arrived = Promise.withResolvers(), release = Promise.withResolvers();
  f.onDraft = async () => {f.onDraft=null;arrived.resolve();await release.promise};
  const a = f.call(prep,{items:[milk]});
  await arrived.promise;
  const blocked = await f.call(prep,{items:[tofu]});
  assert.equal(blocked.isError,true);
  assert.match(blocked.content[0].text,/準備しています/);
  assert.equal(f.calls.filter(c=>c.path==='create_draft').length,1);
  f.db.exec('UPDATE voice_grants SET prepare_until=0');
  const b = payload(await f.call(prep,{items:[tofu]}));
  release.resolve();
  assert.equal((await a).isError,true);
  assert.equal(f.db.prepare('SELECT draft_id FROM voice_grants').get().draft_id,b.draftId);
  assert.equal(payload(await f.call(save,{draftId:b.draftId})).count,1);
});
