import { capturePairing, siteFor } from '../features/voice/pairing';

const env = (import.meta as ImportMeta & { env: Record<string, string> }).env;
export const voiceSite = siteFor(env.VITE_VOICE_ENABLED, env.VITE_VOICE_SITE_ORIGIN);
let entry = capturePairing(voiceSite);

export function consumeVoiceEntry(userId?: string) {
  const current = entry;
  entry = null;
  if (!current) return null;
  if (!userId || current === 'invalid' || current.userId !== userId || current.pairing.expires <= Date.now()) return 'invalid';
  return current.pairing;
}
