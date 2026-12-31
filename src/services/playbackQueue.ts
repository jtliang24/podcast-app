import { INITIAL_STATE } from '../types.ts';
import type { AppState, Episode, EpisodeQueue, QueueAction, QueueTier } from '../types.ts';

export type StateSnapshot = Omit<Partial<AppState>, 'queue'> & {
  queue?: EpisodeQueue | Episode[];
};

export function orderedQueue(queue: EpisodeQueue): Episode[] {
  return [...queue.primary, ...queue.secondary];
}

export function nextEpisode(queue: EpisodeQueue): Episode | null {
  return queue.primary[0] ?? queue.secondary[0] ?? null;
}

export function promoteNext(queue: EpisodeQueue): EpisodeQueue {
  if (queue.primary.length || !queue.secondary.length) return queue;
  return { primary: [queue.secondary[0]], secondary: queue.secondary.slice(1) };
}

// Compound operations promote only after all removals and insertions are complete.
export function withoutQueuedEpisode(queue: EpisodeQueue, id: string): EpisodeQueue {
  const withoutEpisode = (tier: Episode[]) => tier.some(episode => episode.id === id)
    ? tier.filter(episode => episode.id !== id) : tier;
  const primary = withoutEpisode(queue.primary);
  const secondary = withoutEpisode(queue.secondary);
  return primary === queue.primary && secondary === queue.secondary ? queue : { primary, secondary };
}

export function removeQueuedEpisode(queue: EpisodeQueue, id: string): EpisodeQueue {
  return promoteNext(withoutQueuedEpisode(queue, id));
}

export function normalizeState(snapshot: StateSnapshot): AppState {
  const { queue, ...fields } = snapshot;
  return { ...INITIAL_STATE, ...fields, queue: normalizeQueue(queue, fields.lastPlayingEpisode?.id) };
}

export function normalizeQueue(queue: StateSnapshot['queue'], currentId?: string): EpisodeQueue {
  // A newer two-tier queue can include the previous episode before its session update arrives.
  if (!Array.isArray(queue)) return promoteNext(queue ?? INITIAL_STATE.queue);
  const secondary = queue.filter(item => item.id !== currentId);
  return promoteNext({ primary: [], secondary });
}

function insertEpisode(queue: EpisodeQueue, episode: Episode, tier: QueueTier, beforeId?: string): EpisodeQueue {
  const remaining = withoutQueuedEpisode(queue, episode.id);
  const destination = remaining[tier];
  const before = destination.findIndex(item => item.id === beforeId);
  const index = before < 0 ? destination.length : before;
  const other = tier === 'primary' ? 'secondary' : 'primary';
  if (remaining[other] === queue[other] && queue[tier][index]?.id === episode.id) return queue;
  return { ...remaining, [tier]: [...destination.slice(0, index), episode, ...destination.slice(index)] };
}

export function prependQueuedEpisode(queue: EpisodeQueue, episode: Episode): EpisodeQueue {
  const before = queue.primary.find(item => item.id !== episode.id)?.id;
  return insertEpisode(queue, episode, 'primary', before);
}

export function queueEpisode(queue: EpisodeQueue, episode: Episode, action: QueueAction): EpisodeQueue {
  if (action === 'play-next') return prependQueuedEpisode(queue, episode);
  return promoteNext(insertEpisode(queue, episode, action === 'add-to-queue' ? 'secondary' : 'primary'));
}

/** Takes `episode` out of the queue to play it, and puts `previous`, the episode it replaces, at the top. */
export function switchQueuedEpisode(queue: EpisodeQueue, episode: Episode, previous?: Episode): EpisodeQueue {
  const remaining = withoutQueuedEpisode(queue, episode.id);
  if (previous && previous.id !== episode.id) return prependQueuedEpisode(remaining, previous);
  return promoteNext(remaining);
}

export function advanceQueue(queue: EpisodeQueue, finishedId: string) {
  const waiting = withoutQueuedEpisode(queue, finishedId);
  const upcoming = nextEpisode(waiting);
  return { upcoming, queue: upcoming ? removeQueuedEpisode(waiting, upcoming.id) : waiting };
}

export function moveQueuedEpisode(queue: EpisodeQueue, id: string, tier: QueueTier, beforeId?: string): EpisodeQueue {
  if (id === beforeId) return promoteNext(queue);
  const episode = queue.primary.find(item => item.id === id) ?? queue.secondary.find(item => item.id === id);
  return promoteNext(episode ? insertEpisode(queue, episode, tier, beforeId) : queue);
}
