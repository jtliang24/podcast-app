import { HardDrive, Clock } from 'lucide-react';
import SubscriptionsView from './SubscriptionsView';
import type { SubscriptionsProps } from './SubscriptionsView';

interface SidebarProps extends SubscriptionsProps {
  viewMode: 'search' | 'downloads' | 'new-releases';
  setViewMode: (mode: 'downloads' | 'new-releases') => void;
  showSubscriptions: boolean;
}

export default function Sidebar({ viewMode, setViewMode, showSubscriptions, ...subscriptions }: SidebarProps) {
  return (
    <aside className="h-full w-full md:w-64 border-r border-slate-800 flex flex-col bg-slate-900">
      {showSubscriptions && <div className="p-6 border-b border-slate-800 font-bold">
        <span className="tracking-tight">Subscriptions</span>
      </div>}
      <div className="p-4 border-b border-slate-800 flex flex-col space-y-2">
         <button
           onClick={() => setViewMode('downloads')}
           className={`w-full flex items-center space-x-3 p-3 rounded-xl transition-colors ${viewMode === 'downloads' ? 'bg-blue-600' : 'hover:bg-slate-800 text-slate-300'}`}
         >
           <HardDrive size={18} />
           <span className="font-bold text-sm">Downloads</span>
         </button>
         <button
           onClick={() => setViewMode('new-releases')}
           className={`w-full flex items-center space-x-3 p-3 rounded-xl transition-colors ${viewMode === 'new-releases' ? 'bg-blue-600' : 'hover:bg-slate-800 text-slate-300'}`}
         >
           <Clock size={18} />
           <span className="font-bold text-sm">New Releases</span>
         </button>
      </div>

      {showSubscriptions && <SubscriptionsView {...subscriptions} />}
    </aside>
  );
}
