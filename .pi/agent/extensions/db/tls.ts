import { lstat, readFile } from 'node:fs/promises';
import type { ConnectionOptions as TlsConnectionOptions } from 'node:tls';
import type { TlsConfig } from './types.ts';
import { DbToolError } from './types.ts';

const TLS_FILE_BYTES_MAX = 4 * 1024 * 1024;

export interface TlsFiles {
  ca?: Buffer;
  cert?: Buffer;
  key?: Buffer;
  servername?: string;
}

async function readTlsFile(path: string, label: string, privateKey: boolean): Promise<Buffer> {
  try {
    const entry = await lstat(path);
    if (entry.isSymbolicLink()) throw new DbToolError('tls', `${label} must not be a symbolic link.`);
    if (!entry.isFile()) throw new DbToolError('tls', `${label} must be a regular file.`);
    if (privateKey && (entry.mode & 0o077) !== 0) throw new DbToolError('tls', `${label} must have mode 0600.`);
    if (entry.size > TLS_FILE_BYTES_MAX) throw new DbToolError('tls', `${label} exceeds the 4 MiB limit.`);
    return await readFile(path);
  } catch (error) {
    if (error instanceof DbToolError) throw error;
    throw new DbToolError('tls', `Cannot read ${label}: ${error instanceof Error ? error.message : 'unknown error'}`);
  }
}

export async function loadTlsFiles(config: TlsConfig | undefined): Promise<TlsFiles | undefined> {
  if (!config) return undefined;
  const ca = config.caFile === undefined ? undefined : await readTlsFile(config.caFile, 'TLS CA file', false);
  const cert = config.certFile === undefined ? undefined : await readTlsFile(config.certFile, 'TLS client certificate', false);
  const key = config.keyFile === undefined ? undefined : await readTlsFile(config.keyFile, 'TLS client key', true);
  return { ca, cert, key, servername: config.serverName };
}

export function tlsOptions(files: TlsFiles | undefined, host: string): TlsConnectionOptions | undefined {
  if (!files) return undefined;
  return {
    ca: files.ca,
    cert: files.cert,
    key: files.key,
    servername: files.servername ?? host,
    rejectUnauthorized: true,
    minVersion: 'TLSv1.2',
  };
}
