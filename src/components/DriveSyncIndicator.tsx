import type { DriveSyncProgress } from '../services/driveSyncProgress';
import SyncProgress from './SyncProgress';

const label = 'Syncing with Google Drive';
const byteUnits = [
  [1_000_000_000, 'gigabyte'], [1_000_000, 'megabyte'], [1000, 'kilobyte'], [1, 'byte'],
] as const;
const byteFormats = byteUnits.map(([scale, unit]) => ({ scale, format: new Intl.NumberFormat(undefined, {
  style: 'unit', unit, maximumFractionDigits: 1,
}) }));

function formatBytes(bytes: number) {
  const { scale, format } = byteFormats.find(({ scale }) => bytes >= scale) ?? byteFormats[byteFormats.length - 1];
  return format.format(bytes / scale);
}

export default function DriveSyncIndicator({ progress }: { progress: DriveSyncProgress }) {
  if (progress.phase !== 'downloading') {
    const detail = progress.phase === 'uploading' ? 'Uploading local changes' : 'Finding changes';
    return <SyncProgress progress={{ label }} detail={detail} />;
  }
  const { totalBytes, downloadedBytes, appliedBytes } = progress;
  const total = totalBytes === undefined ? undefined : formatBytes(totalBytes);
  const downloaded = formatBytes(downloadedBytes);
  const applied = formatBytes(appliedBytes);
  return <SyncProgress progress={{ label, total: totalBytes, completed: totalBytes === undefined ? undefined : appliedBytes }}
    detail={`${downloaded}${total ? ` of ${total}` : ''} downloaded · ${applied} applied`}
    valueText={total ? `${applied} of ${total} applied` : undefined} />;
}
