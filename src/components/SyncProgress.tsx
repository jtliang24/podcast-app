import { useId } from 'react';
import type { WorkProgress } from '../services/driveArchive';

export default function SyncProgress({ progress }: { progress: WorkProgress }) {
  const label = useId();
  return (
    <div className="w-full space-y-1 text-sm text-slate-300">
      <div className="flex flex-wrap justify-between gap-x-3">
        <span id={label}>{progress.label}</span>
        {progress.total !== undefined && <span aria-hidden="true">{progress.completed} of {progress.total}</span>}
      </div>
      <progress className="block h-2 w-full accent-blue-500" aria-labelledby={label}
        value={progress.completed} max={progress.total} />
    </div>
  );
}
