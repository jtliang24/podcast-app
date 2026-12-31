import { Check, ChevronUp, ListEnd, ListPlus } from 'lucide-react';
import type { QueueAction } from '../types';

const primary = { tier: 'Primary Queue', color: 'text-blue-300', button: 'bg-blue-500/20 hover:bg-blue-500/30' };
const actions = {
  'play-next': { label: 'Play Next', Icon: ChevronUp, ...primary },
  'play-up-next': { label: 'Play Up Next', Icon: ListEnd, ...primary },
  'add-to-queue': {
    label: 'Add to Queue', Icon: ListPlus, tier: 'Secondary Queue',
    color: 'text-teal-300', button: 'bg-teal-500/20 hover:bg-teal-500/30',
  },
};

export function QueueIndicator({ action }: { action: QueueAction }) {
  const { label, tier, color } = actions[action];
  return (
    <span className={`inline-flex min-w-0 items-start gap-1 font-bold ${color}`}>
      <Check size={16} className="shrink-0" aria-hidden="true" />
      <span>{label} · {tier}</span>
    </span>
  );
}

export default function EpisodeQueueActions({ onAction, className, marked, menu }: {
  onAction: (action: QueueAction) => void;
  className: string;
  marked?: QueueAction;
  menu?: boolean;
}) {
  return (Object.keys(actions) as QueueAction[]).map(action => {
    const { Icon, label, button } = actions[action];
    const selected = marked === action;
    const style = menu ? '' : selected ? button : 'bg-slate-800 text-white hover:bg-slate-700';
    return (
      <button key={action} type="button" onClick={() => onAction(action)} className={`${className} ${style}`}>
        {selected ? <QueueIndicator action={action} /> : (
          <>
            <Icon size={16} className="mr-2 shrink-0" aria-hidden="true" />
            {menu && action === 'play-up-next' ? 'Play up next' : label}
          </>
        )}
      </button>
    );
  });
}
