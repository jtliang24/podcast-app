import {
  downloadDriveBytes, DriveError, isArchiveFile, listArchives, listBatchPage, publishArchive, removeDriveFile, reserveFileIds, uploadArchive,
} from './driveService.ts';
import type { DriveFile } from './driveService.ts';
import type { Batch } from './profileChanges.ts';

const day = 24 * 60 * 60 * 1000;
export const compressionIntervals = { daily: day, weekly: 7 * day, monthly: 30 * day };
export type CompressionSchedule = 'off' | keyof typeof compressionIntervals;

export interface WorkProgress {
  label: string;
  completed?: number;
  total?: number;
}

export interface CompressionSizes {
  originalBytes?: number;
  compressedBytes?: number;
}

export interface CompressionProgress extends CompressionSizes {
  work: WorkProgress;
}

export interface CompressionResult extends CompressionSizes {
  status: 'complete' | 'partial' | 'unchanged' | 'failed';
  finishedAt: number;
  savedBytes?: number;
  remainingFiles?: number;
}

export interface CompressionSettings {
  schedule: CompressionSchedule;
  nextAt?: number;
  result?: CompressionResult;
}

export interface CompressionCleanup {
  archiveId: string;
  digest: string;
  originalBytes: number;
  compressedBytes: number;
  remaining: { id: string; bytes: number }[];
  verified?: boolean;
}

export const defaultCompression: CompressionSettings = { schedule: 'off' };

function checkBatch(value: unknown): asserts value is Batch {
  const batch = value as Batch | null;
  if (!batch || typeof batch.id !== 'string' || !batch.id || !Number.isFinite(batch.time)
    || typeof batch.device !== 'string' || !Array.isArray(batch.changes)
    || batch.changes.some(change => !change || typeof change.field !== 'string')) {
    throw new Error('Invalid Drive batch');
  }
}

export function parseDriveBatch(json: string, name: string) {
  const batch: unknown = JSON.parse(json);
  checkBatch(batch);
  if (batch.id !== name) throw new Error('Unexpected Drive batch ID');
  return batch;
}

export async function readArchive(bytes: ArrayBuffer): Promise<Batch[]> {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  const archive = JSON.parse(await new Response(stream).text());
  if (archive?.version !== 1 || !Array.isArray(archive.batches)) throw new Error('Unsupported Drive archive');
  for (const batch of archive.batches) checkBatch(batch);
  return archive.batches;
}

function checkpoint(batch: Batch) {
  const { changes } = batch;
  const progress = changes.find(change => change.field === 'playbackProgress');
  const session = changes.find(change => change.field === 'sessionUrl');
  if (!progress?.value || !progress.key || progress.key !== session?.value
    || progress.value.episodeUrl !== progress.key || !Number.isFinite(progress.value.currentTime)) return;
  const metadata = changes.find(change => change.field === 'episodeMetadata');
  if (changes.length !== (metadata ? 3 : 2)
    || (metadata && (metadata.key !== progress.key || metadata.value?.audioUrl !== progress.key))) return;
  return { url: progress.key, metadata: !!metadata };
}

function newer(candidate: Batch, previous: Batch) {
  return candidate.time > previous.time || (candidate.time === previous.time && candidate.device > previous.device);
}

export function retainDriveBatches(batches: Batch[]) {
  const unique = [...new Map(batches.map(batch => [batch.id, batch])).values()];
  const checkpoints = unique.map(checkpoint);
  const latest = new Map<string, Batch>();
  const latestWithMetadata = new Map<string, Batch>();
  unique.forEach((batch, index) => {
    const item = checkpoints[index];
    if (!item) return;
    const previous = latest.get(item.url);
    if (!previous || newer(batch, previous)) latest.set(item.url, batch);
    const previousWithMetadata = latestWithMetadata.get(item.url);
    if (item.metadata && (!previousWithMetadata || newer(batch, previousWithMetadata))) latestWithMetadata.set(item.url, batch);
  });
  // Both playback fields and any metadata must be superseded under the same merge rules.
  return unique.filter((batch, index) => {
    const item = checkpoints[index];
    if (!item) return true;
    const winner = (item.metadata ? latestWithMetadata : latest).get(item.url);
    return !winner || !newer(winner, batch);
  });
}

async function buildArchive(batches: Batch[]) {
  const json = new Blob([JSON.stringify({ version: 1, batches: retainDriveBatches(batches) })]);
  const stream = json.stream().pipeThrough(new CompressionStream('gzip'));
  return new Blob([await new Response(stream).arrayBuffer()], { type: 'application/gzip' });
}

function reportedSize(file: DriveFile) {
  if (file.size === undefined || !/^\d+$/.test(file.size)) return;
  const size = Number(file.size);
  if (Number.isSafeInteger(size)) return size;
}

async function digest(bytes: ArrayBuffer) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function cleanSources(cleanup: CompressionCleanup, token: string, allowed: () => boolean,
  progress: (update: CompressionProgress) => void,
) {
  const { originalBytes, compressedBytes, remaining } = cleanup;
  const sizes = { originalBytes, compressedBytes };
  const retained = new Map(remaining.map(file => [file.id, file]));
  progress({ ...sizes, work: { label: 'Cleaning up source files', completed: 0, total: remaining.length } });
  for (let start = 0; start < remaining.length; start += 10) {
    if (!allowed()) break;
    const group = remaining.slice(start, start + 10);
    const removed = await Promise.all(group.map(file => removeDriveFile(token, file.id)));
    group.forEach((file, index) => { if (removed[index]) retained.delete(file.id); });
    progress({ ...sizes, work: { label: 'Cleaning up source files', completed: start + group.length, total: remaining.length } });
  }
  progress({ ...sizes, work: { label: 'Finalizing compression' } });
  const stillPresent = [...retained.values()];
  const remainingBytes = stillPresent.reduce((sum, file) => sum + file.bytes, 0);
  return {
    ...sizes, savedBytes: originalBytes - remainingBytes - compressedBytes, remainingFiles: stillPresent.length,
    status: stillPresent.length ? 'partial' as const : 'complete' as const,
    cleanup: stillPresent.length ? { ...cleanup, remaining: stillPresent } : undefined,
  };
}

type RunResult = Omit<CompressionResult, 'finishedAt'> & { cleanup?: CompressionCleanup };

export async function compressDrive(
  token: string, profileId: string, pendingIds: Set<string>, allowed: () => boolean,
  progress: (update: CompressionProgress) => void,
  recovery?: { cleanup?: CompressionCleanup; save: (cleanup: CompressionCleanup | undefined) => Promise<void> },
): Promise<RunResult | undefined> {
  const verifyAndClean = async (cleanup: CompressionCleanup, bytes: ArrayBuffer) => {
    const { archiveId, compressedBytes } = cleanup;
    if (bytes.byteLength !== compressedBytes || await digest(bytes) !== cleanup.digest) {
      if (!cleanup.verified && await removeDriveFile(token, archiveId)) await recovery?.save(undefined);
      throw new Error('Drive archive verification failed');
    }
    if (!allowed()) return;
    const verified = { ...cleanup, verified: true };
    if (!cleanup.verified) await recovery?.save(verified);
    if (!allowed()) return;
    // The upload only becomes discoverable after its bytes have been verified.
    await publishArchive(token, profileId, archiveId);
    if (!(await listArchives(token, profileId)).some(file => file.id === archiveId)) {
      throw new Error('Verified archive is not listed in Drive yet');
    }
    return cleanSources(verified, token, allowed, progress);
  };

  if (recovery?.cleanup) {
    const { cleanup } = recovery;
    const { originalBytes, compressedBytes, archiveId } = cleanup;
    if (!allowed()) return;
    progress({ originalBytes, compressedBytes, work: { label: 'Verifying uploaded archive' } });
    const bytes = await downloadDriveBytes(token, archiveId).catch(error => {
      if (error instanceof DriveError && error.status === 404) return null;
      throw error;
    });
    if (bytes) return verifyAndClean(cleanup, bytes);
    // A later compression can replace this archive. Start from a fresh listing.
    await recovery.save(undefined);
  }

  const sizes: CompressionSizes = {};
  const update = (label: string, completed?: number, total?: number) => progress({ ...sizes, work: { label, completed, total } });
  update('Finding Drive files');
  const sources = new Map<string, DriveFile>();
  let pageToken: string | undefined = '';
  while (pageToken !== undefined) {
    if (!allowed()) return;
    const page = await listBatchPage(token, profileId, pageToken);
    for (const file of page.files) {
      if (!pendingIds.has(file.id)) sources.set(file.id, file);
    }
    pageToken = page.nextPageToken || undefined;
  }

  const files = [...sources.values()];
  const bytesById = new Map(files.map(file => [file.id, reportedSize(file)]));
  if (files.every(file => bytesById.get(file.id) !== undefined)) {
    sizes.originalBytes = files.reduce((sum, file) => sum + bytesById.get(file.id)!, 0);
  }
  if (!allowed()) return;
  if (!files.length) return { ...sizes, status: 'unchanged', savedBytes: 0 };
  if (files.length === 1 && isArchiveFile(files[0]) && sizes.originalBytes !== undefined) {
    return { ...sizes, compressedBytes: sizes.originalBytes, status: 'unchanged', savedBytes: 0 };
  }

  const batches: Batch[] = [];
  update('Reading source files', 0, files.length);
  for (let start = 0; start < files.length; start += 10) {
    if (!allowed()) return;
    const group = files.slice(start, start + 10);
    batches.push(...(await Promise.all(group.map(async file => {
      const bytes = await downloadDriveBytes(token, file.id);
      if (bytesById.get(file.id) === undefined) bytesById.set(file.id, bytes.byteLength);
      return isArchiveFile(file) ? readArchive(bytes) : [parseDriveBatch(new TextDecoder().decode(bytes), file.name)];
    }))).flat());
    update('Reading source files', start + group.length, files.length);
  }
  const originalBytes = files.reduce((sum, file) => sum + bytesById.get(file.id)!, 0);
  sizes.originalBytes = originalBytes;
  if (!allowed()) return;
  if (files.length === 1 && isArchiveFile(files[0])) {
    return { ...sizes, compressedBytes: originalBytes, status: 'unchanged', savedBytes: 0 };
  }
  update('Building compressed archive');
  const archive = await buildArchive(batches);
  sizes.compressedBytes = archive.size;
  update('Checking storage savings');
  if (archive.size >= originalBytes) return { ...sizes, status: 'unchanged', savedBytes: 0 };

  if (!allowed()) return;
  update('Uploading compressed archive');
  const [archiveId] = await reserveFileIds(token, 1);
  const cleanup = {
    archiveId, digest: await digest(await archive.arrayBuffer()), originalBytes, compressedBytes: archive.size,
    remaining: files.map(file => ({ id: file.id, bytes: bytesById.get(file.id)! })),
  };
  await recovery?.save(cleanup);
  if (!allowed()) return;
  let uploadError: unknown;
  try {
    if (await uploadArchive(token, archiveId, archive) !== archiveId) {
      throw new Error('Unexpected Drive archive ID');
    }
  } catch (error) {
    if (error instanceof DriveError && error.status === 401) throw error;
    uploadError = error;
  }
  update('Verifying uploaded archive');
  const downloaded = await downloadDriveBytes(token, archiveId).catch(error => { throw uploadError ?? error; });
  return verifyAndClean(cleanup, downloaded);
}
