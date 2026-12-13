// Fixed destinations only. All identity and keys originate in the private Worker.
const utf8 = new TextEncoder();
const encode = a => Array.from(new Uint8Array(a), n => n.toString(16).padStart(2, '0')).join('');
const decode = h => Uint8Array.from(h.match(/../g), b => parseInt(b, 16));
export const isHex = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
export const uuid = s => typeof s === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(s);
export const random = (size = 32) => encode(crypto.getRandomValues(new Uint8Array(size)));
export const hash = async s => encode(await crypto.subtle.digest('SHA-256', utf8.encode(s)));

// A setting pins exactly one origin; no request, tool argument or redirect can change it.
function webOrigin(origin, mode) {
  if (typeof origin !== 'string' || !origin.startsWith('https://') || origin.length > 8+253) return false;
  const labels = origin.slice(8).split('.');
  return labels.length >= 2 && /^[a-z]{2,63}$/.test(labels.at(-1)) &&
    labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
    (mode === 'test') === origin.endsWith('.invalid') && new URL(origin).origin === origin;
}

export function config(env, mode) {
  if (!env || env.VOICE_ENABLED !== 'true' || env.VOICE_RUNTIME !== mode ||
      !['test', 'live'].includes(mode) || !env.DB?.prepare) return;
  const read = name => env[mode.toUpperCase() + '_' + name];
  const site = read('SITE_ORIGIN'), app = read('APP_ORIGIN'), api = read('SUPABASE_URL');
  const signing = read('VOICE_SITE_SECRET'), sealing = read('VOICE_STORAGE_KEY');
  const key = read('SUPABASE_PUBLISHABLE_KEY'), owner = read('SITE_OWNER_ID');
  const origins = [site, app, api];
  if (!origins.every(origin => webOrigin(origin,mode))
    || (mode === 'live' && (!/^https:\/\/(?:[a-z0-9-]+\.){1,2}chatgpt\.site$/.test(site)
      || !/^https:\/\/[a-z0-9]{20}\.supabase\.co$/.test(api)))
    || new Set(origins).size !== 3 || !isHex(signing) || !isHex(sealing) || signing === sealing
    || typeof key !== 'string' || !/^sb_publishable_[A-Za-z0-9_-]+$/.test(key)
    || typeof owner !== 'string' || !/^[^\s,]{1,255}$/.test(owner)) return;
  return { db: env.DB, site, app, api, signing, sealing, key, owner, mode };
}

// Authenticate configuration, owner, purpose and expiry along with the ciphertext.
export async function crypt(cfg, purpose, value, decrypt = false) {
  const key = await crypto.subtle.importKey('raw', decode(cfg.sealing), 'AES-GCM', false, ['encrypt','decrypt']);
  const iv = decrypt ? value.slice(0, 24) : random(12);
  const params = {name:'AES-GCM', iv:decode(iv), additionalData:utf8.encode(cfg.subject + ':' + purpose)};
  if (!decrypt) return iv + encode(await crypto.subtle.encrypt(params, key, utf8.encode(value)));
  const plain = await crypto.subtle.decrypt(params, key, decode(value.slice(24)));
  const result = new TextDecoder().decode(plain);
  if (!isHex(result)) throw new Error('Invalid sealed value');
  return result;
}

export class EdgeFailure extends Error {}
export async function edge(cfg, path, data, token = '') {
  const operation = path.match(/^\/drafts\/([^/]+)\/(?:commit|recover)$/);
  if (path === '/pairing/exchange' ? token !== '' :
      (!isHex(token) || (path !== '/drafts' && !uuid(operation?.[1])))) throw new EdgeFailure('invalid_input');
  const body = JSON.stringify(data);
  if (utf8.encode(body).length > 16384) throw new EdgeFailure('invalid_input');
  const nonce = random(16), time = String(Math.floor(Date.now() / 1000));
  const material = ['v1', 'POST', path, time, nonce, token, await hash(body)].join('\n');
  const key = await crypto.subtle.importKey('raw', decode(cfg.signing), { name:'HMAC', hash:'SHA-256' }, false, ['sign']);
  const signature = encode(await crypto.subtle.sign('HMAC', key, utf8.encode(material)));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    // Workers supports manual redirects. Never forward signed headers or read a redirect as a result.
    const res = await cfg.send(cfg.api + '/functions/v1/voice-registration' + path, {
      method:'POST', body, redirect:'manual', signal:controller.signal,
      headers:{ 'content-type':'application/json', apikey:cfg.key, 'x-voice-timestamp':time,
        'x-voice-nonce':nonce, 'x-voice-signature':signature, ...(token && {'x-tabedoki-grant':token}) },
    });
    if (res.redirected || res.type === 'opaqueredirect' || res.status < 200 ||
        (res.status >= 300 && res.status < 400)) throw new EdgeFailure('unavailable');
    const result = await res.json();
    if (!res.ok) throw new EdgeFailure(result?.error?.code || 'unavailable');
    return result;
  } finally {
    clearTimeout(timer);
  }
}
