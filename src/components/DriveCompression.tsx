import { useState } from 'react';
import type { CompressionProgress, CompressionSchedule, CompressionSettings, CompressionSizes } from '../services/driveArchive';
import SyncProgress from './SyncProgress';

export interface DriveCompressionProps {
  settings: CompressionSettings;
  progress: CompressionProgress | null;
  canRun: boolean;
  onSchedule: (schedule: CompressionSchedule) => Promise<void>;
  onCompress: () => void;
}

const schedules = { off: 'Off', daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly' } as const;
const number = new Intl.NumberFormat();
const percent = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 });
const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function savings(bytes: number, original: number) {
  return `${number.format(bytes)} bytes (${percent.format(original === 0 ? 0 : bytes / original)})`;
}

function Sizes({ originalBytes, compressedBytes, savedBytes }: CompressionSizes & { savedBytes?: number }) {
  if (originalBytes === undefined && compressedBytes === undefined) return null;
  return (
    <dl className="space-y-1 text-sm text-slate-300">
      {originalBytes !== undefined && (
        <div className="flex flex-wrap justify-between gap-x-3"><dt>Original size</dt><dd>{number.format(originalBytes)} bytes</dd></div>
      )}
      {compressedBytes !== undefined && (
        <div className="flex flex-wrap justify-between gap-x-3"><dt>Compressed size</dt><dd>{number.format(compressedBytes)} bytes</dd></div>
      )}
      {originalBytes !== undefined && compressedBytes !== undefined && (
        <div className="flex flex-wrap justify-between gap-x-3">
          <dt>Estimated savings</dt><dd>{savings(originalBytes - compressedBytes, originalBytes)}</dd>
        </div>
      )}
      {originalBytes !== undefined && savedBytes !== undefined && (
        <div className="flex flex-wrap justify-between gap-x-3 font-semibold text-white">
          <dt>Space saved</dt><dd>{savings(savedBytes, originalBytes)}</dd>
        </div>
      )}
    </dl>
  );
}

export default function DriveCompression({ settings, progress, canRun, onSchedule, onCompress }: DriveCompressionProps) {
  const [draft, setDraft] = useState<Exclude<CompressionSchedule, 'off'> | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const { result } = settings;
  const confirming = settings.schedule === 'off' && draft !== null;

  const saveSchedule = async (schedule: CompressionSchedule) => {
    setSaving(true);
    setError(false);
    try {
      await onSchedule(schedule);
      setDraft(null);
      setConfirmed(false);
    } catch {
      setError(true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <section aria-labelledby="drive-compression-heading" className="space-y-3 border-t border-slate-700 pt-4">
      <h3 id="drive-compression-heading" className="font-semibold">Compress library and playback data</h3>
      <p className="text-sm text-slate-300">
        Update every device that syncs with this library before compressing. Automatic compression runs after sync when the app is open, playback is idle, and your device reports an unmetered connection.
      </p>
      <label className="block space-y-1 text-sm text-slate-200">
        <span>Automatic compression</span>
        <select className="h-11 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-400"
          value={draft ?? settings.schedule} disabled={saving}
          onChange={event => {
            const schedule = event.currentTarget.value as CompressionSchedule;
            if (settings.schedule === 'off') {
              setDraft(schedule === 'off' ? null : schedule);
              if (schedule === 'off') setConfirmed(false);
            } else void saveSchedule(schedule);
          }}>
          {(Object.keys(schedules) as CompressionSchedule[]).map(schedule => (
            <option key={schedule} value={schedule}>{schedules[schedule]}</option>
          ))}
        </select>
      </label>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="min-h-11 rounded-lg bg-slate-800 px-3 text-sm hover:bg-slate-700 disabled:opacity-50"
          onClick={onCompress} disabled={!canRun || !!progress}>Compress now</button>
        {settings.schedule === 'off' && !confirming && (
          <button type="button" className="min-h-11 rounded-lg px-3 text-sm text-blue-300 hover:bg-slate-800"
            onClick={() => setDraft('weekly')}>Enable automatic compression</button>
        )}
      </div>
      {confirming && (
        <div className="space-y-2 rounded-lg border border-slate-700 p-3 text-sm">
          <label className="flex items-start gap-2">
            <input className="mt-1 accent-blue-500" type="checkbox" checked={confirmed}
              onChange={event => setConfirmed(event.currentTarget.checked)} />
            <span>All devices that sync with this library have been updated.</span>
          </label>
          <button type="button" className="min-h-11 rounded-lg bg-blue-700 px-3 font-medium disabled:opacity-50"
            disabled={!confirmed || saving} onClick={() => void saveSchedule(draft)}>Enable</button>
        </div>
      )}
      {error && <p role="alert" className="text-sm text-red-300">Could not save the compression schedule.</p>}
      {progress ? (
        <>
          <SyncProgress progress={progress.work} />
          <Sizes {...progress} />
        </>
      ) : result && (
        <div className="space-y-2 rounded-lg bg-slate-950 p-3">
          <p role="status" className="text-sm text-slate-200">
            {result.status === 'complete' ? 'Compression complete.'
              : result.status === 'failed' ? 'Compression could not be completed.'
              : result.status === 'partial'
                ? `Cleanup incomplete. ${result.remainingFiles} source ${result.remainingFiles === 1 ? 'file remains or could' : 'files remain or could'} not be checked.`
                : 'No additional space saved.'}
            {' '}<time dateTime={new Date(result.finishedAt).toISOString()}>{date.format(result.finishedAt)}</time>
          </p>
          <Sizes {...result} />
        </div>
      )}
    </section>
  );
}
