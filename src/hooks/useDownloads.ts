import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { clearAnalysis, deleteDownload, downloadEpisode, getAllDownloadedEpisodes } from '../services/storageService';
import { isAndroid } from '../services/android';
import { cancelEpisodeAnalysis } from './useTranscriptAnalysis';
import { pinExtras, unpinExtras, unpinExtrasExcept } from '../services/extrasCache';
import {
  automaticDownloadCandidates, downloadPreferencesKey, initializeDownloadPreferences, readDownloadPreferences, saveDownloadPreferences,
} from '../services/downloadPreferences';
import type { DownloadPreferences } from '../services/downloadPreferences';
import { orderedQueue } from '../services/playbackQueue';
import type { DownloadConnection } from '../services/android';
import type { AppState, DownloadRemoval, Episode, EpisodeQueue } from '../types';

export function useDownloadPreferences(ready: boolean, state: AppState) {
  const [preferences, setPreferences] = useState(() => readDownloadPreferences(localStorage));

  useEffect(() => {
    if (ready && !preferences) setPreferences(initializeDownloadPreferences(localStorage, state, isAndroid));
  }, [ready, preferences, state]);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea !== localStorage || event.key !== downloadPreferencesKey) return;
      const saved = readDownloadPreferences(localStorage);
      if (saved) setPreferences(saved);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const updatePreferences = (change: Partial<DownloadPreferences>) => {
    const saved = readDownloadPreferences(localStorage) ?? preferences;
    if (!saved) return;
    const next = { ...saved, ...change };
    saveDownloadPreferences(localStorage, next);
    setPreferences(next);
  };

  return { preferences, updatePreferences };
}

export function useDownloadStorage() {
  const [downloadsReady, setDownloadsReady] = useState(false);
  const [downloadedEpisodes, setDownloadedEpisodes] = useState<Episode[]>([]);
  const [downloadingIds, setDownloadingIds] = useState<Set<string>>(new Set());
  const [finishedIds, setFinishedIds] = useState<Set<string>>(new Set());
  const active = useRef(new Map<string, { discard: boolean }>());
  const removals = useRef(new Map<string, Promise<void>>());
  const latestRead = useRef(0);
  const releasedStalePins = useRef(false);

  const refreshDownloads = useCallback(async () => {
    const read = ++latestRead.current;
    try {
      const episodes = await getAllDownloadedEpisodes();
      if (read === latestRead.current) setDownloadedEpisodes(episodes);
      if (!releasedStalePins.current) {
        // Covers downloads removed while this page wasn't listening, e.g. native cleanup after playback.
        releasedStalePins.current = true;
        void unpinExtrasExcept(episodes.map(episode => episode.id));
      }
    } catch (error) {
      console.error(error);
    } finally {
      if (read === latestRead.current) setDownloadsReady(true);
    }
  }, []);

  // Load downloads on mount
  useEffect(() => {
    void refreshDownloads();
  }, [refreshDownloads]);

  const removeDownload = useCallback((id: string, refresh = true) => {
    const existing = removals.current.get(id);
    if (existing) return existing;
    cancelEpisodeAnalysis(id);
    const removal = deleteDownload(id).then(async () => {
      void unpinExtras(id);
      if (!isAndroid) setDownloadedEpisodes(previous => previous.filter(episode => episode.id !== id));
      else if (refresh) await refreshDownloads();
    }).finally(() => { removals.current.delete(id); });
    removals.current.set(id, removal);
    return removal;
  }, [refreshDownloads]);

  const removeDownloads = useCallback(async (ids: string[], removal: DownloadRemoval) => {
    if (removal === 'finished') {
      // Keep automatic queue downloads from immediately restoring these files.
      setFinishedIds(previous => new Set([...previous, ...ids]));
    }
    const results = await Promise.allSettled(ids.map(id => removeDownload(id, false)));
    if (isAndroid) await refreshDownloads();
    return results.some(result => result.status === 'rejected');
  }, [removeDownload, refreshDownloads]);

  const removeFinished = useCallback(async (id: string) => {
    try {
      await removeDownload(id);
      return true;
    } catch {
      console.warn('Could not remove a finished download.');
      return false;
    }
  }, [removeDownload]);

  const finishDownload = useCallback((id: string) => {
    cancelEpisodeAnalysis(id);
    setFinishedIds(previous => previous.has(id) ? previous : new Set([...previous, id]));
    const attempt = active.current.get(id);
    if (attempt) attempt.discard = true;
    if (isAndroid) {
      void unpinExtras(id);
      void clearAnalysis(id).catch(console.error);
      return; // The playback service owns native cleanup.
    }
    if (!attempt) void removeFinished(id);
  }, [removeFinished]);

  const forgetUnqueuedCompletions = useCallback((queue: Episode[]) => {
    setFinishedIds(previous => {
      if (!previous.size) return previous;
      const stillQueued = new Set(queue.filter(episode => previous.has(episode.id)).map(episode => episode.id));
      return stillQueued.size === previous.size ? previous : stillQueued;
    });
  }, []);

  const startDownload = useCallback(async (episode: Episode) => {
    if (active.current.has(episode.id)) return;
    const attempt = { discard: false };
    active.current.set(episode.id, attempt);
    setDownloadingIds(new Set(active.current.keys()));
    try {
      await removals.current.get(episode.id)?.catch(() => {});
      await downloadEpisode(episode);
      if (isAndroid) await refreshDownloads();
      const kept = !attempt.discard || (!isAndroid && !await removeFinished(episode.id));
      if (kept && !isAndroid) setDownloadedEpisodes(previous => [...previous.filter(item => item.id !== episode.id), episode]);
      // Best effort: keep the chapters and a transcript with the audio for offline playback.
      if (kept) void pinExtras(episode);
    } finally {
      active.current.delete(episode.id);
      setDownloadingIds(new Set(active.current.keys()));
    }
  }, [refreshDownloads, removeFinished]);

  return {
    downloadsReady, downloadedEpisodes, downloadingIds, startDownload, removeDownload, removeDownloads,
    refreshDownloads, finishDownload, finishedIds, forgetUnqueuedCompletions,
  };
}

interface DownloadRequest {
  episode: Episode;
  automatic: boolean;
  approvedOn?: DownloadConnection;
}

interface DownloadPolicyOptions {
  connection: DownloadConnection | null;
  ready: boolean;
  playbackReady: boolean;
  currentEpisode: Episode | null | undefined;
  queue: EpisodeQueue;
  preferences: DownloadPreferences | null;
  storage: ReturnType<typeof useDownloadStorage>;
  onError: (message: string | null) => void;
}

export function useDownloadPolicy({ connection, ready, playbackReady, currentEpisode, queue, preferences, storage, onError }: DownloadPolicyOptions) {
  const autoDownload = preferences?.autoDownload ?? 'off';
  const candidates = useMemo(() => playbackReady ? automaticDownloadCandidates(autoDownload, currentEpisode, queue) : [],
    [autoDownload, playbackReady, currentEpisode, queue]);
  const fullQueue = useMemo(() => {
    const upcoming = orderedQueue(queue);
    return currentEpisode ? [currentEpisode, ...upcoming] : upcoming;
  }, [currentEpisode, queue]);
  const { downloadsReady, downloadedEpisodes, downloadingIds, startDownload, finishedIds, forgetUnqueuedCompletions } = storage;
  const [visible, setVisible] = useState(document.visibilityState === 'visible');
  const [dialogClosures, setDialogClosures] = useState(0);
  const [pending, setPending] = useState<DownloadRequest | null>(null);
  const attempted = useRef(new Set<string>());

  useEffect(() => {
    const onVisibility = () => setVisible(document.visibilityState === 'visible');
    const onClose = (event: Event) => {
      if (event.target instanceof HTMLDialogElement) setDialogClosures(count => count + 1);
    };
    document.addEventListener('visibilitychange', onVisibility);
    document.addEventListener('close', onClose, true);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      document.removeEventListener('close', onClose, true);
    };
  }, []);

  useEffect(() => { attempted.current.clear(); }, [connection]);
  useEffect(() => {
    if (ready && playbackReady) forgetUnqueuedCompletions(fullQueue);
  }, [ready, playbackReady, fullQueue, finishedIds, forgetUnqueuedCompletions]);

  const requestDownload = useCallback((episode: Episode) => {
    setPending(current => current ?? { episode, automatic: false });
  }, []);

  const start = useCallback(({ episode, automatic }: DownloadRequest) => {
    attempted.current.add(episode.id);
    if (!automatic) onError(null);
    void startDownload(episode).catch(error => {
      console.error('Download failed', error);
      if (!automatic) onError('Could not download this episode.');
    });
  }, [startDownload, onError]);

  const transport = connection?.transport;
  const ask = transport === 'cellular' && preferences?.cellularDownload === 'ask';
  const blocked = transport === 'cellular' && preferences?.cellularDownload === 'no';
  const pendingEligible = pending && (!pending.automatic || (
    !finishedIds.has(pending.episode.id) && candidates.some(episode => episode.id === pending.episode.id)
  ));
  const confirmation = ready && downloadsReady && visible && ask && pendingEligible && pending.approvedOn !== connection
    ? pending.episode : null;

  useEffect(() => {
    if (!ready || !downloadsReady || !transport) return;
    const unavailable = (episode: Episode) => downloadingIds.has(episode.id) || downloadedEpisodes.some(item => item.id === episode.id);
    const denial = blocked ? 'Cellular downloads are turned off in Settings.'
      : transport === 'offline' ? 'Connect to the internet to download this episode.' : null;

    if (pending) {
      if (!pendingEligible || unavailable(pending.episode)) {
        setPending(null);
      } else if (denial) {
        if (!pending.automatic) onError(denial);
        setPending(null);
      } else if (!ask || pending.approvedOn === connection) {
        start(pending);
        setPending(null);
      } else if (pending.automatic && !visible) {
        setPending(null);
      }
      return;
    }

    if (denial || downloadingIds.size || !candidates.length) return;
    if (ask && (!visible || document.querySelector('dialog:modal'))) return;
    const next = candidates.find(episode => !finishedIds.has(episode.id) && !attempted.current.has(episode.id) && !unavailable(episode));
    if (!next) return;
    const request = { episode: next, automatic: true };
    if (ask) setPending(current => current ?? request);
    else start(request);
  }, [ready, downloadsReady, connection, transport, ask, blocked, pending, pendingEligible,
    visible, dialogClosures, candidates, downloadingIds, downloadedEpisodes, finishedIds, start, onError]);

  const answerConfirmation = (allow: boolean) => {
    if (!pending || !confirmation || !connection) return;
    if (!allow && fullQueue.some(episode => episode.id === pending.episode.id)) {
      attempted.current.add(pending.episode.id);
    }
    // Recheck the policy before starting, including any connection or settings change since the prompt opened.
    setPending(allow ? { ...pending, approvedOn: connection } : null);
  };

  return { requestDownload, confirmation, answerConfirmation };
}
