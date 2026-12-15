import type { DriveFile } from './driveService.ts';

export type DriveSyncProgress =
  | { phase: 'discovering' | 'uploading' }
  | { phase: 'downloading'; totalBytes?: number; downloadedBytes: number; appliedBytes: number };

export class DriveTransfer {
  private files = new Map<string, { size?: number; received: number }>();
  private appliedBytes = 0;
  private lastUpdate = -Infinity;
  private report: (progress: DriveSyncProgress) => void;

  constructor(report: (progress: DriveSyncProgress) => void) {
    this.report = report;
  }

  add(files: Pick<DriveFile, 'id' | 'size'>[]) {
    for (const file of files) {
      if (this.files.has(file.id)) continue;
      const size = file.size && /^\d+$/.test(file.size) ? Number(file.size) : NaN;
      this.files.set(file.id, { size: Number.isSafeInteger(size) && size >= 0 ? size : undefined, received: 0 });
    }
    this.publish();
  }

  skip(id: string) {
    this.files.delete(id);
  }

  receive(id: string, bytes: number) {
    const file = this.files.get(id)!;
    file.received += bytes;
    if (Date.now() - this.lastUpdate >= 200) this.publish();
  }

  finishFile(id: string) {
    const file = this.files.get(id)!;
    file.size = file.received;
    this.publish();
  }

  commit(ids: Iterable<string>) {
    for (const id of ids) {
      this.appliedBytes += this.files.get(id)!.received;
      this.files.delete(id);
    }
    this.publish();
  }

  publish() {
    if (!this.files.size && !this.appliedBytes) return;
    this.lastUpdate = Date.now();
    let downloadedBytes = this.appliedBytes;
    let totalBytes = this.appliedBytes;
    for (const file of this.files.values()) {
      downloadedBytes += file.received;
      totalBytes += file.size === undefined ? NaN : Math.max(file.size, file.received);
    }
    this.report({ phase: 'downloading', downloadedBytes, appliedBytes: this.appliedBytes,
      totalBytes: Number.isSafeInteger(totalBytes) && totalBytes > 0 ? totalBytes : undefined });
  }
}
