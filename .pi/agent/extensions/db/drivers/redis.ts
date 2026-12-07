import { Redis } from 'ioredis';
import type { DbProfile, DbSession, DbStatementResult, InspectTarget, InspectionPage, JsonObject, RawQueryResult } from '../types.ts';
import { DbToolError } from '../types.ts';
import type { TlsFiles } from '../tls.ts';
import { tlsOptions } from '../tls.ts';
import { assertRedisReadOnly, classifyRedis, redisCommand } from '../sql.ts';
import { toJsonValue } from '../values.ts';

const QUERY_PAGE_SIZE = 200;
const EXPORT_PAGE_SIZE = 1000;
const INSPECT_LIMIT = 200;

function checkSignal(signal: AbortSignal): void {
  if (signal.aborted) throw new DbToolError('cancelled', 'Redis operation cancelled.');
}

function redisRows(value: unknown, page: number, pageSize: number): { columns: string[]; rows: JsonObject[]; truncated: boolean } {
  if (!Array.isArray(value)) {
    return { columns: ['value'], rows: page === 1 ? [{ value: toJsonValue(value) }] : [], truncated: false };
  }
  const start = (page - 1) * pageSize;
  const window = value.slice(start, start + pageSize + 1);
  const rows = window.slice(0, pageSize).map((item, index) => ({ index: start + index, value: toJsonValue(item) }));
  return { columns: ['index', 'value'], rows, truncated: window.length > pageSize };
}

export async function createRedisSession(profile: DbProfile, host: string, port: number, tlsFiles: TlsFiles | undefined): Promise<DbSession> {
  const options = host.startsWith('/')
    ? { path: host, username: profile.username, password: profile.password, db: typeof profile.database === 'number' ? profile.database : 0 }
    : {
        host,
        port,
        username: profile.username,
        password: profile.password,
        db: typeof profile.database === 'number' ? profile.database : 0,
        tls: tlsOptions(tlsFiles, profile.host ?? host),
      };
  const redis = new Redis({
    ...options,
    lazyConnect: true,
    connectTimeout: 15000,
    commandTimeout: 30000,
    maxRetriesPerRequest: 0,
    enableOfflineQueue: false,
    retryStrategy: () => null,
  });
  redis.on('error', () => undefined);
  await redis.connect();
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await redis.quit().catch(() => redis.disconnect());
  };
  const runRead = async (commandText: string, signal: AbortSignal): Promise<unknown> => {
    checkSignal(signal);
    const command = redisCommand(commandText);
    assertRedisReadOnly(command);
    const value = await redis.call(command.command, ...command.args);
    checkSignal(signal);
    return value;
  };
  return {
    engine: 'redis',
    async queryPage(sql: string, page: number, signal: AbortSignal): Promise<RawQueryResult> {
      checkSignal(signal);
      const value = await runRead(sql, signal);
      const result = redisRows(value, page, QUERY_PAGE_SIZE);
      return { ...result, rowsAffected: null };
    },
    async exportRows(sql: string, page: number, signal: AbortSignal): Promise<{ columns: string[]; rows: JsonObject[]; rowsAffected: number | null; truncated: boolean }> {
      checkSignal(signal);
      const value = await runRead(sql, signal);
      const result = redisRows(value, page, EXPORT_PAGE_SIZE);
      return { ...result, rowsAffected: null };
    },
    async execute(sql: string, signal: AbortSignal): Promise<{ statements: DbStatementResult[]; rolledBack: boolean; transaction: 'committed' | 'rolled-back' | 'none' }> {
      checkSignal(signal);
      const command = redisCommand(sql);
      const classification = classifyRedis(command);
      if (classification.denied) throw new DbToolError('permission', `Redis command ${command.command} is denied.`);
      await redis.call(command.command, ...command.args);
      checkSignal(signal);
      return { statements: [{ index: 0, rowsAffected: null }], rolledBack: false, transaction: 'none' };
    },
    async inspect(target: InspectTarget, _schema: string | undefined, _table: string | undefined, pattern: string | undefined, cursor: string | undefined, signal: AbortSignal): Promise<InspectionPage> {
      checkSignal(signal);
      if (target !== 'keys') throw new DbToolError('inspect', 'Redis inspection supports only target "keys".');
      const [nextCursor, keys] = await redis.scan(cursor ?? '0', 'MATCH', pattern ?? '*', 'COUNT', INSPECT_LIMIT) as [string, string[]];
      checkSignal(signal);
      return {
        items: keys.slice(0, INSPECT_LIMIT).map(key => ({ key })),
        truncated: nextCursor !== '0',
        cursor: nextCursor,
      };
    },
    close,
  };
}
