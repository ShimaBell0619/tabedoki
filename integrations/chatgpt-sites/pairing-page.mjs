// The fragment never goes to the HTTP server. Only a random tab binding survives the redirect.
function browser() {
  const params = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, '', location.pathname);
  const key = 'tabedoki.voice.pending';
  const status = document.querySelector('p');
  const valid = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
  if (location.pathname === '/') {
    status.textContent = '同じタブでたべどきに戻り、アカウントの「ChatGPT連携」から「連携を始める」を選んでください。';
    return;
  }
  const start = location.pathname === '/pairing/start';
  async function run() {
    const state = params.get('state'), code = params.get('code');
    if (!valid(state) || params.size !== (start ? 1 : 2) || (!start && !valid(code))) throw Error();
    let browser;
    if (start) {
      const button = document.querySelector('button');
      status.textContent = '次の画面で保存先を確認します。ここではまだ食品の追加を許可しません。';
      button.hidden = false;
      await new Promise(resolve => button.addEventListener('click', resolve, {once:true}));
      button.disabled = true;
      status.textContent = 'たべどきに移動しています…';
      browser = Array.from(crypto.getRandomValues(new Uint8Array(32)), n => n.toString(16).padStart(2,'0')).join('');
      sessionStorage.setItem(key, JSON.stringify({browser, state}));
    } else {
      const pending = JSON.parse(sessionStorage.getItem(key));
      if (!valid(pending?.browser) || pending.state !== state) throw Error();
      browser = pending.browser;
      sessionStorage.removeItem(key);
    }
    const result = await fetch(location.pathname, {
      method:'POST', redirect:'error', credentials:'same-origin', headers:{'content-type':'application/json'},
      body:JSON.stringify(start ? {browser, state} : {browser, state, code}),
    });
    if (!result.ok) throw Error();
    const value = await result.json();
    if (start) location.replace(value.location);
    else if (value.linked === true) status.textContent = '連携しました。たべどきの「ChatGPT連携」で保存先を確認できます。';
    else throw Error();
  }
  run().catch(() => {
    status.textContent = start
      ? '先に本人のアカウントでこの非公開サイトにログインし、同じタブでたべどきに戻って連携をやり直してください。'
      : '連携結果を確認できません。たべどきの「ChatGPT連携」で保存先を確認してください。連携中でも追加できない場合は、解除してから連携をやり直してください。';
  });
}

export function page(app, nonce, headers) {
  const csp = "default-src 'none'; script-src 'nonce-" + nonce + "'; style-src 'nonce-" + nonce +
    "'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
  const html = '<!doctype html><html lang="ja"><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><title>たべどき｜ChatGPT連携</title>' +
    '<style nonce="' + nonce + '">body{font:1rem/1.8 system-ui;color:#25354a;background:#fff;padding:8vh 1.25rem;max-width:28rem;margin:auto}' +
    'h1{font-size:1.4rem;overflow-wrap:anywhere}a{color:#253b54;padding:.75rem 0;display:inline-block}button{font:inherit;min-height:48px;background:#253b54;color:#fff;border:0;border-radius:8px;padding:.5rem 1rem;margin-right:.5rem}:focus-visible{outline:3px solid #b7753b}@media(prefers-color-scheme:dark){body{color:#f0f3f6;background:#0e1115}a{color:inherit}}</style>' +
    '<main><h1>たべどきのChatGPT連携</h1><p role="status">接続を確認しています…</p><button type="button" hidden>保存先を確認する</button><a href="' + app +
    '/">たべどきに戻る</a></main><script nonce="' + nonce + '">(' + browser.toString() + ')()</script></html>';
  return new Response(html, {headers:{...headers, 'content-type':'text/html;charset=utf-8','content-security-policy':csp}});
}
