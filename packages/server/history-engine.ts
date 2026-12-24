import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { HistoryEntry } from '@shared/types';

export const HISTORY_MAX_FILE_BYTES = 512 * 1024;
export const HISTORY_MAX_ENTRIES = 20;

interface StoredIndex {
  absPath: string;
  entries: HistoryEntry[];
}

export class HistoryEngine {
  private readonly historyRoot: string;

  constructor(dataDir: string) {
    this.historyRoot = path.join(dataDir, 'history');
    fs.mkdirSync(this.historyRoot, { recursive: true });
  }

  private bucketDir(absPath: string): string {
    const key = crypto.createHash('sha1').update(path.resolve(absPath)).digest('hex');
    return path.join(this.historyRoot, key);
  }

  private indexPath(bucket: string): string {
    return path.join(bucket, 'index.json');
  }

  private readIndex(bucket: string, absPath: string): StoredIndex {
    const file = this.indexPath(bucket);
    if (!fs.existsSync(file)) {
      return { absPath, entries: [] };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<StoredIndex>;
      return {
        absPath: typeof parsed.absPath === 'string' ? parsed.absPath : absPath,
        entries: Array.isArray(parsed.entries)
          ? parsed.entries.filter(
              (e): e is HistoryEntry =>
                Boolean(e && typeof e.id === 'string' && typeof e.timestamp === 'number' && typeof e.size === 'number'),
            )
          : [],
      };
    } catch {
      return { absPath, entries: [] };
    }
  }

  private writeIndex(bucket: string, data: StoredIndex): void {
    fs.mkdirSync(bucket, { recursive: true });
    const file = this.indexPath(bucket);
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  }

  saveSnapshot(absPath: string, content: string): HistoryEntry | null {
    const size = Buffer.byteLength(content, 'utf8');
    if (size > HISTORY_MAX_FILE_BYTES) return null;

    const bucket = this.bucketDir(absPath);
    fs.mkdirSync(bucket, { recursive: true });
    const index = this.readIndex(bucket, absPath);
    const sha256 = crypto.createHash('sha256').update(content, 'utf8').digest('hex');

    // Deduplicate against most recent snapshot
    if (index.entries.length > 0 && index.entries[0].sha256 === sha256) {
      return index.entries[0];
    }

    const now = Date.now();
    const id = `${now}-${sha256.slice(0, 8)}`;
    const snapPath = path.join(bucket, `${id}.snap`);
    fs.writeFileSync(snapPath, content, 'utf8');

    const entry: HistoryEntry = {
      id,
      timestamp: now,
      size,
      sha256,
    };

    index.entries.unshift(entry);
    // Enforce max 20 snapshots per file (LRU/oldest eviction)
    while (index.entries.length > HISTORY_MAX_ENTRIES) {
      const evicted = index.entries.pop();
      if (evicted) {
        const evictedPath = path.join(bucket, `${evicted.id}.snap`);
        try {
          if (fs.existsSync(evictedPath)) fs.unlinkSync(evictedPath);
        } catch {
          // ignore
        }
      }
    }

    this.writeIndex(bucket, index);
    return entry;
  }

  list(absPath: string): HistoryEntry[] {
    const bucket = this.bucketDir(absPath);
    const index = this.readIndex(bucket, absPath);
    return index.entries
      .filter((e) => fs.existsSync(path.join(bucket, `${e.id}.snap`)))
      .sort((a, b) => b.timestamp - a.timestamp);
  }

  read(absPath: string, id: string): { entry: HistoryEntry; content: string } | null {
    if (!id || !/^[a-zA-Z0-9._-]+$/.test(id)) return null;
    const bucket = this.bucketDir(absPath);
    const index = this.readIndex(bucket, absPath);
    const entry = index.entries.find((e) => e.id === id);
    if (!entry) return null;
    const snapPath = path.join(bucket, `${entry.id}.snap`);
    if (!fs.existsSync(snapPath)) return null;
    const content = fs.readFileSync(snapPath, 'utf8');
    return { entry, content };
  }

  clearForPath(absPath: string): void {
    const bucket = this.bucketDir(absPath);
    try {
      if (fs.existsSync(bucket)) {
        fs.rmSync(bucket, { recursive: true, force: true });
      }
    } catch {
      // ignore
    }
  }
}
