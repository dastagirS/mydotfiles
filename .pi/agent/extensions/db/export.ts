import { createWriteStream } from 'node:fs';
import { link, lstat, rename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { finished } from 'node:stream/promises';
import { withFileMutationQueue } from '@earendil-works/pi-coding-agent';
import type { ExportFormat, JsonObject } from './types.ts';
import { DbToolError } from './types.ts';
import { csvLine } from './values.ts';

const EXPORT_BYTES_MAX = 256 * 1024 * 1024;
const EXPORT_TIMEOUT_MS = 10 * 60 * 1000;

export function exportPath(cwd: string, profile: string, page: number, format: ExportFormat, requested: string | undefined): string {
  if (requested !== undefined) {
    if (requested.includes('\0')) throw new DbToolError('export', 'Export path contains a NUL byte.');
    return isAbsolute(requested) ? requested : resolve(cwd, requested);
  }
  return join(cwd, `pi-db-${profile.replace(/[^A-Za-z0-9_.-]/g, '_')}-page-${page}.${format}`);
}

async function targetExists(path: string): Promise<boolean> {
  try {
    const entry = await lstat(path);
    if (entry.isSymbolicLink()) throw new DbToolError('export', `${path} is a symbolic link; refusing to overwrite it.`);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    if (error instanceof DbToolError) throw error;
    throw new DbToolError('export', `Cannot inspect ${path}: ${error instanceof Error ? error.message : 'unknown error'}`);
  }
}

export async function writeExport(path: string, format: ExportFormat, columns: string[], rows: JsonObject[], overwrite: boolean, signal: AbortSignal): Promise<number> {
  return await withFileMutationQueue(path, async () => {
    const exists = await targetExists(path);
    if (exists && !overwrite) throw new DbToolError('export', `${path} already exists; pass overwrite: true to replace it.`);
    const parent = dirname(path);
    try {
      const parentEntry = await lstat(parent);
      if (!parentEntry.isDirectory()) throw new DbToolError('export', `${parent} is not a directory.`);
    } catch (error) {
      if (error instanceof DbToolError) throw error;
      throw new DbToolError('export', `Export directory ${parent} is unavailable.`);
    }
    const temporary = join(parent, `.pi-db-export-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`);
    const stream = createWriteStream(temporary, { encoding: 'utf8', mode: 0o600, flags: 'wx' });
    let bytes = 0;
    let rowsWritten = 0;
    const deadline = Date.now() + EXPORT_TIMEOUT_MS;
    const write = async (text: string): Promise<void> => {
      if (signal.aborted) throw new DbToolError('export', 'Export cancelled.');
      if (Date.now() > deadline) throw new DbToolError('export', 'Export exceeded the 10 minute limit.');
      bytes += Buffer.byteLength(text, 'utf8');
      if (bytes > EXPORT_BYTES_MAX) throw new DbToolError('export', 'Export exceeded the 256 MiB limit.');
      if (!stream.write(text)) await new Promise<void>((resolve, reject) => {
        const onDrain = (): void => { stream.removeListener('error', onError); resolve(); };
        const onError = (error: Error): void => { stream.removeListener('drain', onDrain); reject(error); };
        stream.once('drain', onDrain);
        stream.once('error', onError);
      });
    };
    try {
      if (format === 'csv') {
        await write(`${columns.map(column => `"${column.replace(/"/g, '""')}"`).join(',')}\r\n`);
        for (const row of rows) {
          if (signal.aborted) throw new DbToolError('export', 'Export cancelled.');
          await write(csvLine(columns, row));
          rowsWritten += 1;
        }
      } else {
        await write('[');
        for (const row of rows) {
          if (signal.aborted) throw new DbToolError('export', 'Export cancelled.');
          if (rowsWritten > 0) await write(',');
          await write(JSON.stringify(row));
          rowsWritten += 1;
        }
        await write(']\n');
      }
      stream.end();
      await finished(stream);
      if (rowsWritten !== rows.length) throw new DbToolError('export', 'Export row count changed unexpectedly.');
      if (exists) await rename(temporary, path);
      else {
        try {
          await link(temporary, path);
        } catch (error) {
          if (error instanceof Error && 'code' in error && error.code === 'EEXIST') throw new DbToolError('export', `${path} already exists.`);
          throw error;
        }
        await unlink(temporary);
      }
      return bytes;
    } catch (error) {
      stream.destroy();
      await unlink(temporary).catch(() => undefined);
      if (error instanceof DbToolError) throw error;
      throw new DbToolError('export', `Cannot write ${path}: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
  });
}
