import pg from 'pg';
import type { QueryResult, QueryResultRow } from 'pg';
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

function rowsFromResult(result: QueryResult<QueryResultRow>): RawQueryResult {
  const columns = result.fields.map(field => field.name);
  const rows = result.rows.map(row => toJsonObject(row));
  return { columns, rows, rowsAffected: result.rowCount };
}

function checkSignal(signal: AbortSignal): void {
  if (signal.aborted) throw new DbToolError('cancelled', 'PostgreSQL operation cancelled.');
}

async function readOnlyQuery<T>(client: pg.Client, signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  checkSignal(signal);
  await client.query('BEGIN READ ONLY');
  try {
    const result = await run();
    checkSignal(signal);
    await client.query('ROLLBACK');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

async function runSingle(client: pg.Client, sql: string): Promise<QueryResult<QueryResultRow>> {
  const result = await client.query(sql);
  if (Array.isArray(result)) throw new DbToolError('postgres', 'Expected one PostgreSQL result set.');
  return result;
}

async function inspectQuery(client: pg.Client, text: string, values: unknown[]): Promise<InspectionPage> {
  const result = await client.query<QueryResultRow>(text, values);
  const items = result.rows.map(row => toJsonObject(row));
  return { items: items.slice(0, INSPECT_LIMIT - 1), truncated: items.length >= INSPECT_LIMIT };
}

export async function createPostgresSession(profile: DbProfile, host: string, port: number, tlsFiles: TlsFiles | undefined): Promise<DbSession> {
  const client = new pg.Client({
    host,
    port,
    user: profile.username,
    password: profile.password,
    database: typeof profile.database === 'string' ? profile.database : undefined,
    ssl: tlsOptions(tlsFiles, profile.host ?? host),
    connectionTimeoutMillis: 15000,
    statement_timeout: QUERY_TIMEOUT_MS,
    query_timeout: QUERY_TIMEOUT_MS,
    application_name: 'pi-db',
  });
  client.on('error', () => undefined);
  await client.connect();
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await client.end().catch(() => undefined);
  };
  return {
    engine: 'postgres',
    async queryPage(sql: string, page: number, signal: AbortSignal): Promise<RawQueryResult> {
      const pageable = isPageableSql(sql, false, true);
      const statement = pageable ? paginateSql(sql, page, QUERY_PAGE_SIZE, QUERY_PAGE_SIZE + 1) : sql;
      return await readOnlyQuery(client, signal, async () => {
        const result = await runSingle(client, statement);
        if (pageable) return rowsFromResult(result);
        assertUnpagedRows(result.rows.length);
        const window = slicePage(result.rows, page, QUERY_PAGE_SIZE);
        return {
          columns: result.fields.map(field => field.name),
          rows: window.rows.map(row => toJsonObject(row)),
          rowsAffected: result.rowCount,
          truncated: window.truncated,
        };
      });
    },
    async exportRows(sql: string, page: number, signal: AbortSignal): Promise<{ columns: string[]; rows: JsonObject[]; rowsAffected: number | null; truncated: boolean }> {
      const pageable = isPageableSql(sql, false, true);
      const statement = pageable ? paginateSql(sql, page, EXPORT_PAGE_SIZE, EXPORT_PAGE_SIZE + 1) : sql;
      const result = await readOnlyQuery(client, signal, async () => await runSingle(client, statement));
      if (pageable) {
        const rows = rowsFromResult(result);
        return { columns: rows.columns, rows: rows.rows.slice(0, EXPORT_PAGE_SIZE), rowsAffected: rows.rowsAffected, truncated: rows.rows.length > EXPORT_PAGE_SIZE };
      }
      assertUnpagedRows(result.rows.length);
      const window = slicePage(result.rows, page, EXPORT_PAGE_SIZE);
      return {
        columns: result.fields.map(field => field.name),
        rows: window.rows.map(row => toJsonObject(row)),
        rowsAffected: result.rowCount,
        truncated: window.truncated,
      };
    },
    async execute(sql: string, signal: AbortSignal): Promise<{ statements: DbStatementResult[]; rolledBack: boolean; transaction: 'committed' | 'rolled-back' | 'none' }> {
      checkSignal(signal);
      const classification = classifySql(sql, false, true);
      if (classification.transactionControl) throw new DbToolError('transaction', 'Transaction control is managed by the db tool; remove BEGIN, COMMIT, ROLLBACK, or SAVEPOINT.');
      const statements = splitSql(sql, false, true);
      if (statements.length === 0) throw new DbToolError('sql', 'SQL is empty.');
      const results: DbStatementResult[] = [];
      if (classification.transactional || !classification.canWrite) {
        await client.query(classification.canWrite ? 'BEGIN' : 'BEGIN READ ONLY');
        try {
          for (let index = 0; index < statements.length; index += 1) {
            checkSignal(signal);
            const result = await runSingle(client, statements[index].sql);
            results.push({ index, rowsAffected: result.rowCount });
          }
          checkSignal(signal);
          await client.query('COMMIT');
          return { statements: results, rolledBack: false, transaction: 'committed' };
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw new DbToolError('postgres', `Statement failed and the transaction was rolled back: ${error instanceof Error ? error.message : 'unknown error'}`);
        }
      }
      for (let index = 0; index < statements.length; index += 1) {
        checkSignal(signal);
        const result = await runSingle(client, statements[index].sql);
        results.push({ index, rowsAffected: result.rowCount });
      }
      return { statements: results, rolledBack: false, transaction: 'none' };
    },
    async inspect(target: InspectTarget, schema: string | undefined, table: string | undefined, _pattern: string | undefined, _cursor: string | undefined, signal: AbortSignal): Promise<InspectionPage> {
      checkSignal(signal);
      if (target === 'keys') throw new DbToolError('inspect', 'Redis key inspection is only available for Redis profiles.');
      if ((target === 'columns' || target === 'indexes') && !table) throw new DbToolError('inspect', 'This inspection target requires table.');
      return await readOnlyQuery(client, signal, async () => {
        if (target === 'schemas') {
          return await inspectQuery(client,
            `SELECT nspname AS name FROM pg_catalog.pg_namespace WHERE nspname NOT LIKE 'pg_%' AND nspname <> 'information_schema' ORDER BY nspname LIMIT ${INSPECT_LIMIT}`, []);
        }
        if (target === 'tables') {
          return await inspectQuery(client,
            `SELECT table_schema AS schema, table_name AS name, table_type AS type FROM information_schema.tables WHERE ($1::text IS NULL OR table_schema = $1) AND table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY table_schema, table_name LIMIT ${INSPECT_LIMIT}`, [schema ?? null]);
        }
        if (target === 'columns') {
          return await inspectQuery(client,
            `SELECT table_schema AS schema, table_name AS name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name = $1 AND ($2::text IS NULL OR table_schema = $2) ORDER BY ordinal_position LIMIT ${INSPECT_LIMIT}`, [table, schema ?? null]);
        }
        return await inspectQuery(client,
          `SELECT schemaname AS schema, tablename AS name, indexname, indexdef AS definition FROM pg_indexes WHERE tablename = $1 AND ($2::text IS NULL OR schemaname = $2) ORDER BY schemaname, indexname LIMIT ${INSPECT_LIMIT}`, [table, schema ?? null]);
      });
    },
    close,
  };
}
