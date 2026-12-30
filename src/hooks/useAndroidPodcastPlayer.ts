import { useCallback, useEffect, useRef, useState } from 'react';
import type { Episode } from '../types';
import { AndroidDownloads, AndroidPlayback } from '../services/android';
import type { AndroidPlaybackState } from '../services/android';
import {
  androidPlaybackOpen, androidPlaybackQueue, androidPlaybackTrack, androidSleepTimer, applyAndroidPlayback,
} from '../services/androidPlaybackState';
import { resumePoint } from '../services/driveSync';
import type { ResumePoint } from '../services/driveSync';
import { speedFor } from '../services/preferences';
import { clampVolume } from '../services/playerVolume';
import { SLEEP_TIMER_EXTENSION_MS } from '../services/sleepTimer';
import type { SleepTimer, SleepTimerControls, SleepTimerOption } from '../services/sleepTimer';
import { formatTime } from './usePodcastPlayer';
import type { UsePodcastPlayerProps } from './usePodcastPlayer';

type Command = Omit<Parameters<typeof AndroidPlayback.control>[0], 'profile'>;

interface VolumeChange {
  value: number;
  timer?: number;
}

export function useAndroidPodcastPlayer({
  profile, ready, state, updateState, remoteSession, sessionUpdated, skipBackwardSeconds, skipForwardSeconds,
  autoRemoveFinishedDownloads, finishDownload, refreshDownloads,
}: UsePodcastPlayerProps) {
  const [volume, setVolumeState] = useState(1);
  const pendingVolume = useRef<VolumeChange | null>(null);
  const [playback, setPlayback] = useState<AndroidPlaybackState | null>(null);
  // PlaybackService runs the sleep timer, because the WebView can be suspended. This mirrors its snapshots.
  const [sleepTimer, setSleepTimerState] = useState<SleepTimer | null>(null);
  const [connectionError, setConnectionError] = useState(false);
  const [remoteOffer, setRemoteOffer] = useState<ResumePoint | null>(null);
  const [acknowledgedRevision, setAcknowledgedRevision] = useState(0);
  const storage = useRef({ state, updateState, sessionUpdated, autoRemoveFinishedDownloads });
  const active = useRef(false);
  const operations = useRef(Promise.resolve());
  const saving = useRef(false);
  const lastCleanupRevision = useRef(0);

  useEffect(() => {
    storage.current = { state, updateState, sessionUpdated, autoRemoveFinishedDownloads };
  }, [state, updateState, sessionUpdated, autoRemoveFinishedDownloads]);
  useEffect(() => { setRemoteOffer(remoteSession); }, [remoteSession]);

  const request = useCallback((command: Command | (() => Command), change?: VolumeChange) => {
    const run = async () => {
      if (!active.current || (change && pendingVolume.current !== change)) return;
      const snapshot = await AndroidPlayback.control({ ...(typeof command === 'function' ? command() : command), profile });
      if (!active.current) return;
      const cleaned = snapshot.changes.filter(change => change.downloadCleanup && (change.revision ?? 0) > lastCleanupRevision.current);
      if (cleaned.length) {
        lastCleanupRevision.current = snapshot.revision;
        for (const change of cleaned) finishDownload(change.episode.id);
        void refreshDownloads();
      }
      if (!pendingVolume.current || pendingVolume.current === change) setVolumeState(clampVolume(snapshot.volume));
      setPlayback(snapshot);
      setSleepTimerState(previous => androidSleepTimer(snapshot.sleep, previous, Date.now()));
      setConnectionError(false);
      if (saving.current || !snapshot.changes.length) return;
      saving.current = true;
      const observedAt = Math.max(...snapshot.changes.map(change => change.updated));
      void storage.current.updateState((previous, versions) => applyAndroidPlayback(previous, snapshot, versions),
        snapshot.urgent, !snapshot.urgent, observedAt)
        .then(async saved => {
          if (saved && active.current) {
            await AndroidPlayback.control({ profile, action: 'acknowledge', revision: snapshot.revision });
            if (active.current && snapshot.changes.some(change => change.selected || change.finished || change.demoted)) {
              setAcknowledgedRevision(snapshot.revision);
            }
          }
        })
        .catch(() => { /* The service retains these changes for the next reconciliation. */ })
        .finally(() => { saving.current = false; });
    };
    operations.current = operations.current.then(run).catch(() => {
      if (active.current) setConnectionError(true);
    }).finally(() => {
      if (pendingVolume.current === change) pendingVolume.current = null;
    });
    return operations.current;
  }, [profile, finishDownload, refreshDownloads]);

  // Coalesce slider events before dispatch. An in-flight response can only confirm its own selection.
  const setVolume = useCallback((value: number, final = false) => {
    const previous = pendingVolume.current;
    const level = clampVolume(value);
    if (!previous && level === volume) return;
    setVolumeState(level);
    if (previous?.timer !== undefined && !final) {
      previous.value = level;
      return;
    }
    if (previous?.timer !== undefined) window.clearTimeout(previous.timer);
    else if (previous?.value === level) return;
    const change: VolumeChange = { value: level };
    pendingVolume.current = change;
    const send = () => {
      change.timer = undefined;
      void request({ action: 'volume', volume: change.value }, change);
    };
    if (final) send();
    else change.timer = window.setTimeout(send, 80);
  }, [request, volume]);

  const open = useCallback(() => request(() => {
    const { state, autoRemoveFinishedDownloads, sessionUpdated } = storage.current;
    return androidPlaybackOpen(state, autoRemoveFinishedDownloads, sessionUpdated);
  }), [request]);

  useEffect(() => {
    if (!ready) return;
    active.current = true;
    void open();

    let pending = false;
    const poll = () => {
      if (pending || document.visibilityState !== 'visible') return;
      pending = true;
      void request({ action: 'snapshot' }).finally(() => { pending = false; });
    };
    const timer = window.setInterval(poll, 1000);
    const resume = () => { void request({ action: 'snapshot' }).then(refreshDownloads); };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') resume();
    };
    const listener = AndroidDownloads.addListener('resume', resume);
    void listener.catch(() => { /* Visibility changes also refresh downloads. */ });
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      active.current = false;
      window.clearTimeout(pendingVolume.current?.timer);
      pendingVolume.current = null;
      window.clearInterval(timer);
      void listener.then(handle => handle.remove()).catch(() => {});
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [open, ready, request, refreshDownloads]);

  const { queue, subscriptions, playbackProgress, playbackSpeed, podcastPlaybackSpeeds } = state;
  useEffect(() => {
    if (ready) void request({ action: 'preferences', skipBackwardSeconds, skipForwardSeconds, autoRemoveFinishedDownloads });
  }, [ready, request, skipBackwardSeconds, skipForwardSeconds, autoRemoveFinishedDownloads]);

  useEffect(() => {
    if (ready) void request(() => ({ action: 'queue', queue: androidPlaybackQueue(storage.current.state) }));
  }, [ready, queue, subscriptions, playbackProgress, playbackSpeed, podcastPlaybackSpeeds, acknowledgedRevision, request]);

  const currentEpisode = playback?.episode ?? null;
  const currentId = currentEpisode?.id;
  const currentSpeed = speedFor(state, currentEpisode?.podcastId);
  // Change the current track's speed in place; queued tracks get theirs from the queue.
  useEffect(() => {
    if (ready && currentId) void request({ action: 'speed', episodeId: currentId, playbackSpeed: currentSpeed });
  }, [ready, request, currentId, currentSpeed]);
  const playingPodcast = state.subscriptions.find(p => p.feedUrl === currentEpisode?.podcastId) ?? null;
  const offer = remoteOffer ?? resumePoint(state);
  const togglePlay = useCallback(() => {
    setRemoteOffer(null);
    void request({ action: 'toggle' });
  }, [request]);
  const playEpisode = useCallback((episode: Episode) => {
    if (currentEpisode?.id === episode.id) {
      togglePlay();
    } else {
      setRemoteOffer(null);
      void request({
        action: 'select', track: androidPlaybackTrack(storage.current.state, episode), autoplay: true, demote: true,
      });
    }
  }, [currentEpisode, request, togglePlay]);
  const skip = useCallback((seconds: number) => {
    setRemoteOffer(null);
    void request({ action: 'skip', time: seconds });
  }, [request]);
  const seek = (time: number) => {
    setRemoteOffer(null);
    void request({ action: 'seek', time });
  };
  const continueListening = () => {
    if (!offer) return;
    setRemoteOffer(null);
    void request({ action: 'select', track: androidPlaybackTrack(state, offer.episode, offer.time), autoplay: true });
  };
  const setSleepTimer = useCallback((option: SleepTimerOption) => {
    void request(
      option.kind === 'time' ? { action: 'sleep', mode: 'time', minutes: option.minutes }
        : option.kind === 'position' ? { action: 'sleep', mode: 'position', until: option.until, episodeId: option.episodeId }
          : { action: 'sleep', mode: 'episode' },
    );
  }, [request]);
  const extendSleepTimer = useCallback(() => {
    void request({ action: 'sleep', mode: 'extend', extendMs: SLEEP_TIMER_EXTENSION_MS });
  }, [request]);
  const cancelSleepTimer = useCallback(() => { void request({ action: 'sleep', mode: 'off' }); }, [request]);
  const sleep: SleepTimerControls = { sleepTimer, setSleepTimer, extendSleepTimer, cancelSleepTimer };
  const retry = () => {
    if (connectionError) void open();
    else togglePlay();
  };

  return {
    sourceRevision: playback?.sourceRevision ?? null,
    playbackSource: playback?.playbackSource ?? '',
    currentEpisode, playingPodcast, offer, hasRemoteOffer: !!remoteOffer, continueListening,
    isPlaying: playback?.playing ?? false,
    currentTime: playback?.time ?? 0,
    duration: playback?.duration ?? 0,
    playbackReady: ready && playback !== null, volume, setVolume,
    playbackError: connectionError || (playback?.error ?? false),
    retry, togglePlay, skip, seek, formatTime, playEpisode, ...sleep,
    audioRef: null, audioEvents: {},
  };
}
