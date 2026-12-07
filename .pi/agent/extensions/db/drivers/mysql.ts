import { createConnection, type Connection, type FieldPacket, type ResultSetHeader, type RowDataPacket, type SslOptions } from 'mysql2/promise';
import type { DbProfile, DbSession, DbStatementResult, InspectTarget, InspectionPage, JsonObject, RawQueryResult } from '../types.ts';
import { DbToolError } from '../types.ts';
import type { TlsFiles } from '../tls.ts';
import { tlsOptions } from '../tls.ts';
import { isPageableSql, paginateSql, classifySql, splitSql } from '../sql.ts';
import { assertUnpagedRows, slicePage, toJsonObject } from '../values.ts';

const QUERY_PAGE_SIZE = 200;
const EXPORT_PAGE_SIZE = 1000;
const QUERY_TIMEOUT_MS = 30000;
const INSPECT_LIMIT = 201;

type MysqlResult = RowDataPacket[] | RowDataPacket[][] | ResultSetHeader | ResultSetHeader[];
type MysqlQueryResult = [MysqlResult, FieldPacket[]];

function checkSignal(signal: AbortSignal): void {
  if (signal.aborted) throw new DbToolError('cancelled', 'MySQL operation cancelled.');
}

function isRows(value: MysqlResult): value is RowDataPacket[] {
  return Array.isArray(value) && (value.length === 0 || !Array.isArray(value[0]));
}

function rowsFromResult(result: MysqlResult, fields: FieldPacket[]): RawQueryResult {
  if (!isRows(result)) throw new DbToolError('mysql', 'Expected one MySQL result set.');
  const columns = fields.map(field => field.name);
  return { columns, rows: result.map(row => toJsonObject(row)), rowsAffected: null };
}

function affectedFromResult(result: MysqlResult): number | null {
  if (Array.isArray(result)) return null;
  return result.affectedRows;
}

function statementResults(result: MysqlResult): DbStatementResult[] {
  if (Array.isArray(result)) {
    return result.map((entry, index) => ({ index, rowsAffected: Array.isArray(entry) ? null : entry.affectedRows }));
  }
  return [{ index: 0, rowsAffected: result.affectedRows }];
}

async function runSingle(connection: Connection, sql: string): Promise<MysqlQueryResult> {
  return await connection.query({ sql, timeout: QUERY_TIMEOUT_MS }) as MysqlQueryResult;
}

async function readOnlyQuery<T>(connection: Connection, signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  checkSignal(signal);
  await connection.query('START TRANSACTION READ ONLY');
  try {
    const result = await run();
    checkSignal(signal);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback().catch(() => undefined);
    throw error;
  }
}

async function inspectQuery(connection: Connection, sql: string, values: (string | null)[]): Promise<InspectionPage> {
  const [result] = await connection.query({ sql, values, timeout: QUERY_TIMEOUT_MS }) as MysqlQueryResult;
  if (!isRows(result)) throw new DbToolError('mysql', 'Expected one MySQL inspection result set.');
  const items = result.map(row => toJsonObject(row));
  return { items: items.slice(0, INSPECT_LIMIT - 1), truncated: items.length >= INSPECT_LIMIT };
}

export async function createMysqlSession(profile: DbProfile, host: string, port: number, tlsFiles: TlsFiles | undefined): Promise<DbSession> {
  const tls = tlsOptions(tlsFiles, profile.host ?? host);
  const ssl: (SslOptions & { servername?: string }) | undefined = tls ? {
    ca: tls.ca as Buffer | undefined,
    cert: tls.cert as Buffer | undefined,
    key: tls.key as Buffer | undefined,
    rejectUnauthorized: true,
    minVersion: 'TLSv1.2',
    verifyIdentity: true,
    servername: tls.servername,
  } : undefined;
  const socketPath = profile.host?.startsWith('/') ? profile.host : undefined;
  const connection = await createConnection({
    ...(socketPath ? { socketPath } : { host, port }),
    user: profile.username,
    password: profile.password,
    database: typeof profile.database === 'string' ? profile.database : undefined,
    ssl,
    connectTimeout: 15000,
    multipleStatements: true,
    charset: 'utf8mb4',
    allowPublicKeyRetrieval: !ssl && (profile.host === '127.0.0.1' || profile.host === 'localhost' || profile.host === '::1'),
  });
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await connection.end().catch(() => undefined);
  };
  return {
    engine: 'mysql',
    async queryPage(sql: string, page: number, signal: AbortSignal): Promise<RawQueryResult> {
      checkSignal(signal);
      const pageable = isPageableSql(sql, true);
      const statement = pageable ? paginateSql(sql, page, QUERY_PAGE_SIZE, QUERY_PAGE_SIZE + 1) : sql;
      const [result, fields] = await readOnlyQuery(connection, signal, async () => await runSingle(connection, statement));
      checkSignal(signal);
      if (pageable) return rowsFromResult(result, fields);
      if (!isRows(result)) throw new DbToolError('mysql', 'Expected one MySQL result set.');
      assertUnpagedRows(result.length);
      const window = slicePage(result, page, QUERY_PAGE_SIZE);
      return {
        columns: fields.map(field => field.name),
        rows: window.rows.map(row => toJsonObject(row)),
        rowsAffected: null,
        truncated: window.truncated,
      };
    },
    async exportRows(sql: string, page: number, signal: AbortSignal): Promise<{ columns: string[]; rows: JsonObject[]; rowsAffected: number | null; truncated: boolean }> {
      checkSignal(signal);
      const pageable = isPageableSql(sql, true);
      const statement = pageable ? paginateSql(sql, page, EXPORT_PAGE_SIZE, EXPORT_PAGE_SIZE + 1) : sql;
      const [result, fields] = await readOnlyQuery(connection, signal, async () => await runSingle(connection, statement));
      if (pageable) {
        const rows = rowsFromResult(result, fields);
        return { columns: rows.columns, rows: rows.rows.slice(0, EXPORT_PAGE_SIZE), rowsAffected: null, truncated: rows.rows.length > EXPORT_PAGE_SIZE };
      }
      if (!isRows(result)) throw new DbToolError('mysql', 'Expected one MySQL result set.');
      assertUnpagedRows(result.length);
      const window = slicePage(result, page, EXPORT_PAGE_SIZE);
      return {
        columns: fields.map(field => field.name),
        rows: window.rows.map(row => toJsonObject(row)),
        rowsAffected: null,
        truncated: window.truncated,
      };
    },
    async execute(sql: string, signal: AbortSignal): Promise<{ statements: DbStatementResult[]; rolledBack: boolean; transaction: 'committed' | 'rolled-back' | 'none' }> {
      checkSignal(signal);
      const classification = classifySql(sql, true);
      if (classification.transactionControl) throw new DbToolError('transaction', 'Transaction control is managed by the db tool; remove START TRANSACTION, COMMIT, ROLLBACK, or SAVEPOINT.');
      const statements = splitSql(sql, true);
      if (statements.length === 0) throw new DbToolError('sql', 'SQL is empty.');
      if (classification.canWrite && !classification.transactional) {
        const [result] = await runSingle(connection, sql);
        checkSignal(signal);
        return { statements: statementResults(result), rolledBack: false, transaction: 'none' };
      }
      await connection.query(classification.canWrite ? 'START TRANSACTION' : 'START TRANSACTION READ ONLY');
      try {
        const results: DbStatementResult[] = [];
        for (let index = 0; index < statements.length; index += 1) {
          checkSignal(signal);
          const [result] = await runSingle(connection, statements[index].sql);
          results.push({ index, rowsAffected: affectedFromResult(result) });
        }
        checkSignal(signal);
        await connection.commit();
        return { statements: results, rolledBack: false, transaction: 'committed' };
      } catch (error) {
        await connection.rollback().catch(() => undefined);
        throw new DbToolError('mysql', `Statement failed and the transaction was rolled back: ${error instanceof Error ? error.message : 'unknown error'}`);
      }
    },
    async inspect(target: InspectTarget, schema: string | undefined, table: string | undefined, _pattern: string | undefined, _cursor: string | undefined, signal: AbortSignal): Promise<InspectionPage> {
      checkSignal(signal);
      if (target === 'keys') throw new DbToolError('inspect', 'Redis key inspection is only available for Redis profiles.');
      if ((target === 'columns' || target === 'indexes') && !table) throw new DbToolError('inspect', 'This inspection target requires table.');
      const tableName = table ?? '';
      if (target === 'schemas') {
        return await readOnlyQuery(connection, signal, async () => await inspectQuery(connection,
          `SELECT schema_name AS name FROM information_schema.schemata WHERE schema_name NOT IN ('mysql', 'information_schema', 'performance_schema', 'sys') ORDER BY schema_name LIMIT ${INSPECT_LIMIT}`, []));
      }
      if (target === 'tables') {
        return await readOnlyQuery(connection, signal, async () => await inspectQuery(connection,
          `SELECT table_schema AS \`schema\`, table_name AS name, table_type AS type FROM information_schema.tables WHERE (? IS NULL OR table_schema = ?) ORDER BY table_schema, table_name LIMIT ${INSPECT_LIMIT}`, [schema ?? null, schema ?? null]));
      }
      if (target === 'columns') {
        return await readOnlyQuery(connection, signal, async () => await inspectQuery(connection,
          `SELECT table_schema AS \`schema\`, table_name AS name, column_name AS \`column\`, data_type AS \`type\`, is_nullable AS \`nullable\`, column_default AS \`default\` FROM information_schema.columns WHERE table_name = ? AND (? IS NULL OR table_schema = ?) ORDER BY ordinal_position LIMIT ${INSPECT_LIMIT}`, [tableName, schema ?? null, schema ?? null]));
      }
      return await readOnlyQuery(connection, signal, async () => await inspectQuery(connection,
        `SELECT table_schema AS \`schema\`, table_name AS name, index_name AS \`index\`, GROUP_CONCAT(column_name ORDER BY seq_in_index) AS \`columns\`, non_unique FROM information_schema.statistics WHERE table_name = ? AND (? IS NULL OR table_schema = ?) GROUP BY table_schema, table_name, index_name, non_unique ORDER BY table_schema, table_name, index_name LIMIT ${INSPECT_LIMIT}`, [tableName, schema ?? null, schema ?? null]));
    },
    close,
  };
}
