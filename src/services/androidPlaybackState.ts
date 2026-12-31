import type { AppState, Episode } from '../types.ts';
import type { AndroidPlaybackState, AndroidSleepState, AndroidTrack } from './android.ts';
import { resumePoint } from './driveSync.ts';
import { versionTime } from './profileChanges.ts';
import type { Profile } from './profileChanges.ts';
import { getPreferences, speedFor } from './preferences.ts';
import { recordPodcastPlay } from './subscriptionSort.ts';
import { orderedQueue, prependQueuedEpisode, promoteNext, withoutQueuedEpisode } from './playbackQueue.ts';
import type { SleepTimer } from './sleepTimer.ts';

/** How far a reported `time` timer may drift from the one shown before it's replaced. */
const SLEEP_TIMER_DRIFT_MS = 1000;

export function androidPlaybackTrack(state: AppState, episode: Episode,
  time = state.playbackProgress[episode.audioUrl]?.currentTime ?? 0): AndroidTrack {
  const podcast = state.subscriptions.find(p => p.feedUrl === episode.podcastId);
  return {
    episode, time, podcastTitle: podcast?.title, artworkUrl: podcast?.artworkUrl,
    playbackSpeed: speedFor(state, episode.podcastId),
  };
}

export function androidPlaybackQueue(state: AppState) {
  return orderedQueue(state.queue).map(episode => androidPlaybackTrack(state, episode));
}

export function androidPlaybackOpen(state: AppState, autoRemoveFinishedDownloads: boolean, sessionUpdated?: number) {
  const point = resumePoint(state);
  const { skipBackwardSeconds, skipForwardSeconds } = getPreferences(state);
  return {
    action: 'open' as const,
    track: point ? androidPlaybackTrack(state, point.episode, point.time) : undefined,
    updated: Math.max(sessionUpdated ?? 0, point ? state.playbackProgress[point.episode.audioUrl]?.lastUpdated ?? 0 : 0) || undefined,
    queue: androidPlaybackQueue(state),
    skipBackwardSeconds,
    skipForwardSeconds,
    autoRemoveFinishedDownloads,
  };
}

/**
 * The sleep timer the service reports, as a `SleepTimer` read at `now`. Returns `previous` when it still describes
 * the same timer, so the countdown in each snapshot doesn't replace it every second.
 */
export function androidSleepTimer(sleep: AndroidSleepState | undefined, previous: SleepTimer | null,
  now: number): SleepTimer | null {
  switch (sleep?.mode) {
    case 'time': {
      const endsAt = now + Math.max(0, sleep.remainingMs);
      if (previous?.kind === 'time' && (Math.abs(previous.endsAt - endsAt) <= SLEEP_TIMER_DRIFT_MS
        || (sleep.remainingMs <= 0 && previous.endsAt <= now))) return previous;
      return { kind: 'time', endsAt };
    }
    case 'episode':
      return previous?.kind === 'episode' ? previous : { kind: 'episode' };
    case 'position':
      return previous?.kind === 'position' && previous.episodeId === sleep.episodeId
        && Math.abs(previous.until - sleep.until) < 0.001 ? previous
        : { kind: 'position', until: sleep.until, episodeId: sleep.episodeId };
    default:
      return null;
  }
}

function playbackSessionTime(playback: AndroidPlaybackState) {
  const audioUrl = playback.episode?.audioUrl;
  return Math.max(0, ...playback.changes
    .filter(change => audioUrl ? change.episode.audioUrl === audioUrl && !change.finished && !change.demoted : change.finished)
    .map(change => change.updated));
}

export function applyAndroidPlayback(state: AppState, playback: AndroidPlaybackState, versions?: Profile['versions']): AppState {
  if (!playback.changes.length) return state;
  const playbackProgress = { ...state.playbackProgress };
  const playedEpisodes = { ...state.playedEpisodes };
  let podcastLastPlayed = state.podcastLastPlayed;
  let queue = state.queue;
  const queueUpdated = versionTime(versions, 'queue') ?? 0;
  const sessionUpdated = versionTime(versions, 'lastPlayingEpisode') ?? 0;

  for (const change of playback.changes) {
    const { audioUrl, id } = change.episode;
    const lastPlayed = change.lastPlayed ?? (change.finished ? change.updated : 0);
    if (change.episode.podcastId) podcastLastPlayed = recordPodcastPlay(podcastLastPlayed, change.episode.podcastId, lastPlayed);
    if (change.finished && change.updated > (versionTime(versions, 'playedEpisodes', id) ?? 0)) playedEpisodes[id] = true;
    const previous = playbackProgress[audioUrl];
    const progressUpdated = versionTime(versions, 'playbackProgress', audioUrl) ?? 0;
    if (change.updated <= Math.max(progressUpdated, state.lastPlayingEpisode?.audioUrl === audioUrl ? sessionUpdated : 0)) continue;
    if (previous?.lastUpdated > change.updated) continue;
    if (change.updated > queueUpdated) {
      if (change.finished || (change.selected && previous?.lastUpdated !== change.updated)) {
        queue = withoutQueuedEpisode(queue, id);
      } else if (change.demoted && previous?.lastUpdated !== change.updated) {
        queue = prependQueuedEpisode(queue, change.episode);
      }
    }
    if (change.finished) {
      delete playbackProgress[audioUrl];
    } else if (previous?.lastUpdated !== change.updated || previous.currentTime !== change.time
      || previous.duration !== change.duration) {
      playbackProgress[audioUrl] = {
        episodeUrl: audioUrl,
        currentTime: change.time,
        duration: change.duration,
        lastUpdated: change.updated,
      };
    }
  }

  const existing = state.lastPlayingEpisode;
  const sessionTime = playbackSessionTime(playback);
  const incomingProgress = playback.episode ? versionTime(versions, 'playbackProgress', playback.episode.audioUrl) ?? 0 : 0;
  const existingProgress = existing ? state.playbackProgress[existing.audioUrl]?.lastUpdated ?? 0 : 0;
  const useNativeSession = sessionTime > Math.max(sessionUpdated, incomingProgress) && sessionTime >= existingProgress;
  const episode = useNativeSession ? playback.episode : existing;
  if (useNativeSession && episode && sessionTime > queueUpdated) queue = withoutQueuedEpisode(queue, episode.id);
  return { ...state, playbackProgress, playedEpisodes, podcastLastPlayed, queue: promoteNext(queue), lastPlayingEpisode: episode };
}
