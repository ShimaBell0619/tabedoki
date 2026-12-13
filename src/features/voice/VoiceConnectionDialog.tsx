import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Icon } from '../../components/Icon';
import { completePairing, startPairing, type Pairing, type VoiceAction } from './pairing';

type Props = {
  userId: string; email: string; site: string; pairing?: Pairing;
  request: (userId: string, action: VoiceAction, signal: AbortSignal, body?: Record<string, string>) => Promise<Record<string, unknown>>;
  onClose: () => void;
};
type Status = 'loading' | 'unlinked' | 'linked' | 'confirm-revoke' | 'revoked' | 'disabled' | 'error';

export function VoiceConnectionDialog({ userId, email, site, pairing, request, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const active = useRef<AbortController | null>(null);
  const [status, setStatus] = useState<Status>('loading');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [version, setVersion] = useState(0);
  useEffect(() => {
    dialog.current?.showModal();
    const controller = new AbortController();
    active.current = controller;
    const signal = controller.signal;
    request(userId, 'connection', signal).then(result => {
      if (signal.aborted) return;
      if (result.enabled === false) setStatus('disabled');
      else if (result.enabled === true && typeof result.connected === 'boolean') setStatus(result.connected ? 'linked' : 'unlinked');
      else setStatus('error');
    }).catch(() => { if (!signal.aborted) setStatus('error'); });
    return () => controller.abort();
  }, [request, userId, version]);

  function restart() {
    try { startPairing(site, userId); }
    catch { setError('このブラウザで連携を開始できません。サイトデータの利用を許可してください。'); }
  }
  async function submit() {
    const signal = active.current?.signal;
    if (!signal || signal.aborted || busy) return;
    setBusy(true);
    setError('');
    try {
      if (status === 'confirm-revoke') {
        const result = await request(userId, 'connection/revoke', signal, {});
        if (signal.aborted) return;
        if (result.revoked !== true) throw new Error();
        setStatus('revoked');
      } else if (status === 'unlinked' && pairing) {
        if (pairing.expires <= Date.now()) throw new Error();
        const { challenge, state } = pairing;
        const result = await request(userId, 'pairing/authorize', signal, { challenge, state });
        if (!signal.aborted) completePairing(site, pairing, result);
      }
    } catch {
      if (!signal.aborted) setError(status === 'confirm-revoke'
        ? '解除を確認できません。閉じて連携状況を確認してください。'
        : '連携を完了できませんでした。最初からやり直してください。');
    } finally { if (!signal.aborted) setBusy(false); }
  }

  return <dialog ref={dialog} onClose={onClose} onCancel={event => { if (busy) event.preventDefault(); }}
    aria-labelledby="voice-heading"
    className="m-auto max-h-[92dvh] w-[min(94vw,460px)] overflow-auto rounded-[18px] border border-border bg-surface p-0 text-foreground shadow-[0_24px_90px_#212B3840] backdrop:bg-[#1F2937B3] mobile:max-h-[94dvh] mobile:w-[calc(100vw-24px)]">
    <div className="flex flex-col gap-4 p-6 text-sm leading-relaxed mobile:p-4 [&_p]:m-0">
      <div className="flex items-center justify-between gap-3">
        <h2 id="voice-heading" className="m-0 text-xl font-bold">ChatGPT連携</h2>
        <Button variant="ghost" size="icon" type="button" aria-label="閉じる" disabled={busy}
          onClick={() => dialog.current?.close()}><Icon name="x" /></Button>
      </div>
      <p className="rounded-lg bg-panel p-3 wrap-anywhere">保存先<span className="block font-semibold">{email}</span></p>
      {status === 'loading' && <p role="status">連携状況を確認中…</p>}
      {status === 'disabled' && <p role="status">現在、連携を利用できません。</p>}
      {status === 'error' && <>
        <p role="alert">連携状況を取得できません。ログインと接続を確認してください。</p>
        <Button type="button" variant="secondary" onClick={() => { setStatus('loading'); setVersion(v => v + 1); }}>再確認</Button>
      </>}
      {status === 'unlinked' && <>
        <p>{pairing ? 'このアカウントへの食品追加を許可しますか？' : '未連携です。ChatGPTから音声や文字で食品を登録できます。'}</p>
        <p>許可するのは食品の追加だけです。今ある在庫の閲覧・編集・削除はできません。</p>
        <p className="text-[13px] wrap-anywhere">連携先：{new URL(site).hostname}<br />ログアウトしても連携は続きます。解除はこの画面から行えます。</p>
      </>}
      {status === 'linked' && <>
        <p role="status">連携中 · 食品の追加のみ</p>
        <p>ChatGPTから追加した食品が見えないときは、アカウントメニューの「再取得」を選んでください。</p>
        <Button type="button" variant="secondary" onClick={() => setStatus('confirm-revoke')}>連携を解除</Button>
      </>}
      {status === 'confirm-revoke' && <p>ChatGPTとの連携を解除しますか？ 新しい食品の追加を停止します。登録済みの食品は残ります。</p>}
      {status === 'revoked' && <p role="status">連携を解除しました。登録済みの食品は残っています。</p>}
      {error && <p role="alert" className="rounded-lg bg-expired-surface p-3 text-expired">{error}</p>}
      {status === 'unlinked' && (pairing && !error
        ? <Button type="button" disabled={busy} onClick={submit}>{busy ? '処理中…' : '食品の追加を許可する'}</Button>
        : <Button type="button" onClick={restart}>{error ? '連携をやり直す' : '連携を始める'}</Button>)}
      {status === 'confirm-revoke' && <>
        <Button type="button" disabled={busy} onClick={submit}>{busy ? '処理中…' : '解除する'}</Button>
        <Button type="button" variant="secondary" disabled={busy} onClick={() => { setError(''); setStatus('linked'); }}>戻る</Button>
      </>}
    </div>
  </dialog>;
}
