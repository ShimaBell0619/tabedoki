// App-initiated, one-tab handoff. Never store a code, credential or food data here.
const pendingKey = 'tabedoki:voice:pending';
const lifetime = 5 * 60_000;
const hex64 = /^[a-f0-9]{64}$/;
export type VoiceAction = 'connection' | 'pairing/authorize' | 'connection/revoke';
export type Pairing = { challenge: string; state: string; expires: number };

export function siteFor(flag?: string, origin?: string) {
  return flag === 'true' && origin && /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){1,2}chatgpt\.site$/.test(origin)
    ? origin : null;
}

export function startPairing(site: string, userId: string) {
  const state = Array.from(crypto.getRandomValues(new Uint8Array(32)), n => n.toString(16).padStart(2, '0')).join('');
  sessionStorage.setItem(pendingKey, JSON.stringify({ userId, site, state, expires: Date.now() + lifetime }));
  location.assign(site + '/pairing/start#state=' + state);
}

// Strip only our own fragment before the auth library inspects the URL.
export function capturePairing(site: string | null): { userId: string; pairing: Pairing } | 'invalid' | null {
  const params = new URLSearchParams(location.hash.slice(1));
  if (!params.has('voice_challenge')) return null;
  const { pathname, search } = location;
  history.replaceState(history.state, '', pathname + search);
  if (!site) return null;
  try {
    const raw = sessionStorage.getItem(pendingKey);
    sessionStorage.removeItem(pendingKey);
    if (pathname !== '/' || search || !raw || params.size !== 2) return 'invalid';
    const challenge = params.get('voice_challenge') ?? '';
    const state = params.get('state') ?? '';
    const pending = JSON.parse(raw);
    if (!hex64.test(challenge) || !hex64.test(state) || state !== pending.state || site !== pending.site
      || typeof pending.userId !== 'string' || !Number.isSafeInteger(pending.expires) || pending.expires <= Date.now()) return 'invalid';
    return { userId: pending.userId, pairing: { challenge, state, expires: pending.expires } };
  } catch { return 'invalid'; }
}

export function completePairing(site: string, pairing: Pairing, value: Record<string, unknown>) {
  if (typeof value.code !== 'string' || !hex64.test(value.code) || value.state !== pairing.state
    || typeof value.expiresAt !== 'string' || !(Date.parse(value.expiresAt) > Date.now())) {
    throw new Error('連携結果を確認できません。');
  }
  // Fixed Site only. Do not put the response in chat, storage, query strings or browser history.
  location.replace(site + '/pairing/complete#code=' + value.code + '&state=' + pairing.state);
}
