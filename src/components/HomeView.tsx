import { ChevronRight, Clock, ListMusic, Podcast as PodcastIcon } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { Episode, EpisodeQueue, Podcast } from '../types';
import { orderedQueue } from '../services/playbackQueue';

type Destination = 'new-releases' | 'queue' | 'subscriptions';

interface HomeProps {
  releases: Episode[];
  refreshing: boolean;
  waiting: EpisodeQueue;
  subscriptions: Podcast[];
  onOpen: (kind: Destination) => void;
}

export default function HomeView({ releases, refreshing, waiting, subscriptions, onOpen }: HomeProps) {
  const artwork = new Map(subscriptions.map(podcast => [podcast.feedUrl, podcast.artworkUrl]));
  const previews = (episodes: Episode[]) => episodes.map(({ id, title, podcastId }) => ({
    id, title, artworkUrl: artwork.get(podcastId),
  }));
  const panels: {
    kind: Destination;
    title: string;
    icon: LucideIcon;
    items: { id: string; title: string; artworkUrl?: string }[];
    empty: string;
  }[] = [
    {
      kind: 'new-releases', title: 'New Releases', icon: Clock,
      items: previews(releases.slice(0, 3)),
      empty: refreshing ? 'Fetching latest episodes…' : 'No new releases to show.',
    },
    {
      kind: 'queue', title: 'Queue', icon: ListMusic,
      items: previews(orderedQueue(waiting).slice(0, 2)),
      empty: 'Your queue is empty.',
    },
    {
      kind: 'subscriptions', title: `Subscriptions (${subscriptions.length})`, icon: PodcastIcon,
      items: subscriptions.slice(0, 4).map(podcast => ({ ...podcast, id: podcast.feedUrl })),
      empty: 'Search for a podcast to start your library.',
    },
  ];

  return (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,17rem),1fr))] gap-4">
      {panels.map(({ kind, title, icon: Icon, items, empty }) => (
        <button
          key={kind}
          type="button"
          data-home-panel={kind}
          onClick={() => onOpen(kind)}
          className="flex min-w-0 flex-col gap-3 rounded-2xl border border-slate-800 bg-slate-900 p-4 text-left hover:border-slate-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400"
        >
          <span className="flex w-full items-center gap-2 text-lg font-bold">
            <Icon size={20} className="text-blue-300" aria-hidden="true" />
            {title}
            <ChevronRight size={18} className="ml-auto text-slate-400" aria-hidden="true" />
          </span>
          {items.length === 0 && <span className="text-sm text-slate-400">{empty}</span>}
          {items.map(item => (
            <span key={item.id} className="flex w-full items-center gap-3 text-sm text-slate-200">
              {item.artworkUrl && <img src={item.artworkUrl} alt="" className="h-10 w-10 shrink-0 rounded-md" />}
              <span className="line-clamp-2 break-words">{item.title}</span>
            </span>
          ))}
        </button>
      ))}
    </div>
  );
}
