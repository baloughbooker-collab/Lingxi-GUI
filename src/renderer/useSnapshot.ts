import { useEffect, useState } from 'react';
import type { LingxiSnapshot } from '../shared/types';

const FALLBACK_SNAPSHOT: LingxiSnapshot = {
  voiceState: 'STANDBY',
  taskState: 'IDLE',
  orbState: 'STANDBY',
  islandExpanded: false,
  activeProject: null,
  activeTask: null,
  pendingApproval: null,
  transcripts: [],
  lastError: null,
  env: {
    agyAvailable: false,
    codexAvailable: false,
    dshAvailable: false,
    sherpaAvailable: false,
    kwsModelReady: false,
    dashscopeKeyConfigured: false,
  },
};

export function useSnapshot() {
  const state = useState<LingxiSnapshot>(FALLBACK_SNAPSHOT);
  const [, setSnapshot] = state;
  useEffect(() => {
    const api = window.lingxi;
    if (!api) return;
    let receivedPush = false;
    let cancelled = false;
    const unsubscribe = api.onSnapshot(snapshot => {
      if (cancelled) return;
      receivedPush = true;
      setSnapshot(snapshot);
    });
    void api.getSnapshot().then(snapshot => {
      if (!cancelled && !receivedPush) setSnapshot(snapshot);
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [setSnapshot]);
  return state;
}
