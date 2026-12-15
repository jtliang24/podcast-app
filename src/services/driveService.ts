import type { Batch } from './profileChanges.ts';

const filesUrl = 'https://www.googleapis.com/drive/v3/files';
const changesUrl = 'https://www.googleapis.com/drive/v3/changes';
const uploadUrl = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart';
const requestTimeout = 15_000;

export class DriveError extends Error {
  status: number;
  retryAt: number;
  reason?: string;

  constructor(status: number, retryAt = 0, reason?: string) {
    super(`Drive request failed (HTTP ${status})`);
    this.status = status;
    this.retryAt = retryAt;
    this.reason = reason;
  }
}

export function isDriveFileUnavailable(error: unknown) {
  return error instanceof DriveError && (error.status === 404 || (error.status === 403
    && ['appNotAuthorizedToFile', 'insufficientFilePermissions', 'insufficientPermissions'].includes(error.reason ?? '')));
}

type DownloadBytes = (bytes: number) => void;

async function driveFetch(accessToken: string, url: string, options?: RequestInit, binary?: false, onBytes?: DownloadBytes): Promise<string>;
async function driveFetch(accessToken: string, url: string, options: RequestInit, binary: true, onBytes?: DownloadBytes): Promise<ArrayBuffer>;
async function driveFetch(accessToken: string, url: string, options: RequestInit = {}, binary = false, onBytes?: DownloadBytes) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), requestTimeout);
  try {
    const response = await fetch(url, {
      ...options, headers: { Authorization: `Bearer ${accessToken}`, ...options.headers },
      cache: 'no-store', signal: controller.signal,
    });
    if (!response.ok) {
      const retry = response.headers.get('Retry-After');
      const retryAt = retry && /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry ?? '');
      const details = response.status === 403 ? await response.json().catch(() => null) : null;
      throw new DriveError(response.status, retryAt || 0, details?.error?.errors?.[0]?.reason);
    }
    const body = onBytes && response.body ? new Response(response.body.pipeThrough(new TransformStream<Uint8Array>({
      transform(chunk, stream) {
        onBytes(chunk.byteLength);
        stream.enqueue(chunk);
      },
    }))) : response;
    return binary ? await body.arrayBuffer() : await body.text();
  } finally {
    clearTimeout(timer);
  }
}

export interface DriveFile { id: string; name: string; size?: string }
export const isArchiveFile = (file: DriveFile) => file.name.endsWith('.archive.gz');
interface FilePage { files: DriveFile[]; nextPageToken?: string }

async function listFilePage(token: string, query: string, pageToken = ''): Promise<FilePage> {
  const params = new URLSearchParams({
    spaces: 'appDataFolder', q: `trashed = false and ${query}`,
    fields: 'nextPageToken,files(id,name,size)', pageSize: '1000', orderBy: 'createdTime',
  });
  if (pageToken) params.set('pageToken', pageToken);
  return JSON.parse(await driveFetch(token, `${filesUrl}?${params}`));
}

async function listFiles(token: string, query: string) {
  const files: DriveFile[] = [];
  let pageToken: string | undefined;
  do {
    const page = await listFilePage(token, query, pageToken);
    files.push(...page.files);
    pageToken = page.nextPageToken;
  } while (pageToken);
  return files;
}

export async function searchStateFile(token: string, expected?: string | null) {
  const files = await listFiles(token, "name = 'podcast_state.json'");
  return (expected ? files.find(file => file.id === expected) : files[0])?.id ?? null;
}

export async function getStateFileSize(token: string, fileId: string): Promise<string | undefined> {
  const { size } = JSON.parse(await driveFetch(token, `${filesUrl}/${encodeURIComponent(fileId)}?fields=size`));
  return size;
}

export function downloadStateFile(token: string, fileId: string, onBytes?: DownloadBytes) {
  return driveFetch(token, `${filesUrl}/${encodeURIComponent(fileId)}?alt=media`, {}, false, onBytes);
}

export function downloadDriveBytes(token: string, fileId: string, onBytes?: DownloadBytes) {
  return driveFetch(token, `${filesUrl}/${encodeURIComponent(fileId)}?alt=media`, {}, true, onBytes);
}

async function createFile(token: string, metadata: object, content: string | Blob): Promise<string> {
  const boundary = crypto.randomUUID();
  const part = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`;
  const mimeType = typeof content === 'string' ? 'application/json' : content.type;
  const metadataPart = part + JSON.stringify({ ...metadata, parents: ['appDataFolder'], mimeType }) + '\r\n';
  const end = `\r\n--${boundary}--\r\n`;
  const body = typeof content === 'string' ? metadataPart + part + content + end
    : new Blob([metadataPart, `--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`, content, end]);
  const response = await driveFetch(token, uploadUrl, {
    method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body,
  });
  return JSON.parse(response).id;
}

export function createStateFile(token: string, content: string) {
  return createFile(token, { name: 'podcast_state.json' }, content);
}

export async function reserveFileIds(token: string, count = 20): Promise<string[]> {
  const response = await driveFetch(token, `${filesUrl}/generateIds?count=${count}&space=appDataFolder`);
  const { ids } = JSON.parse(response);
  if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !id)) {
    throw new Error('Drive did not reserve file IDs');
  }
  return ids;
}

function profileQuery(profileId: string) {
  const escapedId = profileId.replaceAll('\\', '\\\\').replaceAll("'", "\\'");
  return `appProperties has { key='profile' and value='${escapedId}' }`;
}

export function listBatchPage(token: string, profileId: string, pageToken: string) {
  return listFilePage(token, profileQuery(profileId), pageToken);
}

export async function listArchives(token: string, profileId: string) {
  const files = await listFiles(token, `${profileQuery(profileId)} and appProperties has { key='kind' and value='archive' }`);
  return files.filter(isArchiveFile);
}

export async function getStartPageToken(token: string): Promise<string> {
  const { startPageToken } = JSON.parse(await driveFetch(token, `${changesUrl}/startPageToken`));
  if (!startPageToken) throw new Error('Drive did not return a start page token');
  return startPageToken;
}

interface ChangePage {
  changes: { removed?: boolean; file?: DriveFile & { trashed?: boolean; appProperties?: Record<string, string> } }[];
  nextPageToken?: string;
  newStartPageToken?: string;
}

export async function listChangePage(token: string, profileId: string, pageToken: string) {
  const params = new URLSearchParams({
    spaces: 'appDataFolder', pageToken, pageSize: '50',
    fields: 'nextPageToken,newStartPageToken,changes(removed,file(id,name,size,trashed,appProperties))',
  });
  const page: ChangePage = JSON.parse(await driveFetch(token, `${changesUrl}?${params}`));
  const files = page.changes.flatMap(({ removed, file }) =>
    !removed && file && !file.trashed && file.appProperties?.profile === profileId ? [file] : []);
  const nextToken = page.nextPageToken ?? page.newStartPageToken;
  if (!nextToken) throw new Error('Drive did not return a change page token');
  return { files, nextToken, more: !!page.nextPageToken, removed: page.changes.some(change => change.removed || change.file?.trashed) };
}

export async function uploadBatch(token: string, profileId: string, fileId: string, batch: Batch) {
  try {
    await createFile(token, { id: fileId, name: batch.id, appProperties: { profile: profileId } }, JSON.stringify(batch));
  } catch (error) {
    // Drive returns 409 when a previous create with this reserved ID succeeded.
    if (!(error instanceof DriveError && error.status === 409)) throw error;
  }
}

export function uploadArchive(token: string, fileId: string, archive: Blob) {
  return createFile(token, { id: fileId, name: `${crypto.randomUUID()}.archive.gz` }, archive);
}

export function publishArchive(token: string, profileId: string, fileId: string) {
  return driveFetch(token, `${filesUrl}/${encodeURIComponent(fileId)}?fields=id`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ appProperties: { profile: profileId, kind: 'archive' } }),
  });
}

export async function removeDriveFile(token: string, fileId: string) {
  const url = `${filesUrl}/${encodeURIComponent(fileId)}`;
  try {
    await driveFetch(token, url, { method: 'DELETE' });
    return true;
  } catch (error) {
    if (error instanceof DriveError && error.status === 404) return true;
    if (error instanceof DriveError && error.status === 401) return false;
    // A lost response can hide a successful delete. Count only confirmed removals.
    return driveFetch(token, `${url}?fields=id`).then(() => false,
      error => error instanceof DriveError && error.status === 404);
  }
}
