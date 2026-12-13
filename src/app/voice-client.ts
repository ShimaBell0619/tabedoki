import { projectUrl, supabase } from '../data/supabase';
import type { VoiceAction } from '../features/voice/pairing';
import { voiceSite } from './voice-entry';

const env = (import.meta as ImportMeta & { env: Record<string, string> }).env;

export async function voiceRequest(userId: string, action: VoiceAction, signal: AbortSignal, body?: Record<string, string>) {
  if (!voiceSite || !supabase || !projectUrl || !userId) throw new Error('連携を利用できません。');
  const { data: { session }, error } = await supabase.auth.getSession();
  if (error || session?.user.id !== userId || !session.access_token) throw new Error('ログインを確認してください。');
  const response = await fetch(projectUrl.replace(/\/$/, '') + '/functions/v1/voice-registration/' + action, {
    method: action === 'connection' ? 'GET' : 'POST',
    headers: {
      apikey: env.VITE_SUPABASE_PUBLISHABLE_KEY, Authorization: 'Bearer ' + session.access_token,
      ...(body && { 'Content-Type': 'application/json' }),
    },
    ...(body && { body: JSON.stringify(body) }),
    credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  });
  if (!response.ok) throw new Error('連携状況を確認できません。');
  return await response.json() as Record<string, unknown>;
}
