import { useEffect, useRef, useState } from 'react';
import type { AppData } from '../domain/app-data';
import type { DataStore, Snapshot } from '../data/cloud';

/** Keep a single committed snapshot; failed or ambiguous writes block all edits until reload. */
export function useCloudData(store: DataStore, initial: Snapshot, showError: (message: string) => void, onRefreshed: () => void, refreshOnReturn: boolean) {
  const [data, setData] = useState<AppData>(initial.data);
  const committed = useRef(data);
  const pending = useRef(false);
  const active = useRef(true);
  const [saving, setSaving] = useState(false);
  const [showSaving, setShowSaving] = useState(false);
  const indicatorTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      if (indicatorTimer.current !== null) window.clearTimeout(indicatorTimer.current);
    };
  }, []);
  function startSaving() {
    pending.current = true;
    setSaving(true);
    indicatorTimer.current = window.setTimeout(() => {
      indicatorTimer.current = null;
      if (active.current) setShowSaving(true);
    }, 400);
  }
  function finishSaving() {
    pending.current = false;
    if (indicatorTimer.current !== null) window.clearTimeout(indicatorTimer.current);
    indicatorTimer.current = null;
    if (active.current) { setSaving(false); setShowSaving(false); }
  }
  const [blocked, setBlockedState] = useState(false);
  const blockedRef = useRef(false);
  function setBlocked(value: boolean) { blockedRef.current = value; setBlockedState(value); }

  useEffect(() => {
    if (!refreshOnReturn || !store.reconcile) return;
    let timer: number | undefined;
    let request: AbortController | undefined;
    // Both modal food/template editors and inline lot forms hold unsaved drafts.
    const idle = () => active.current && !pending.current && !blockedRef.current
      && document.visibilityState === 'visible' && !document.querySelector('dialog[open], .stock-add-form');
    function cancel() {
      window.clearTimeout(timer);
      request?.abort();
      request = undefined;
    }
    function resume() {
      if (document.visibilityState !== 'visible') return cancel();
      if (request || !idle()) return;
      // A single return can trigger pageshow, visibilitychange and focus together.
      window.clearTimeout(timer);
      timer = window.setTimeout(async () => {
        if (!idle()) return;
        const current = new AbortController();
        request = current;
        try {
          await store.reconcile?.(current.signal, next => {
            if (!idle()) return false;
            committed.current = next;
            setData(next);
            return true;
          });
        } catch { /* A passive read must not block edits or clear a failed save. */ }
        finally { if (request === current) request = undefined; }
      }, 150);
    }
    function restored(event: PageTransitionEvent) { if (event.persisted) resume(); }
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('focus', resume);
    window.addEventListener('pageshow', restored);
    window.addEventListener('pagehide', cancel);
    return () => {
      cancel();
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('focus', resume);
      window.removeEventListener('pageshow', restored);
      window.removeEventListener('pagehide', cancel);
    };
  }, [store, refreshOnReturn]);

  async function commitData(next: AppData): Promise<boolean> {
    if (!active.current || blockedRef.current || pending.current) return false;
    startSaving();
    try {
      const saved = await store.save(next);
      if (!active.current) return false;
      committed.current = saved.data;
      setData(saved.data);
      return true;
    } catch (error) {
      if (active.current) { showError(error instanceof Error ? error.message : '保存できません。'); setBlocked(true); }
      return false;
    } finally { finishSaving(); }
  }
  async function refresh() {
    if (!active.current || pending.current) return;
    startSaving();
    try {
      const saved = await store.load();
      if (!saved) throw new Error('クラウドデータが見つかりません。再ログインしてください。');
      if (!active.current) return;
      committed.current = saved.data; setData(saved.data); setBlocked(false);
      onRefreshed();
    } catch (error) { if (active.current) { showError(error instanceof Error ? error.message : '再取得できません。'); setBlocked(true); } }
    finally { finishSaving(); }
  }

  return { data, committed, saving, showSaving, blocked, commitData, refresh };
}
