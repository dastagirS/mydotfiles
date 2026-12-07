import { DatabaseSync } from 'node:sqlite';
import type { DbExecuteResult, DbProfile, DbSession, DbStatementResult, InspectTarget, InspectionPage, JsonObject, RawQueryResult } from '../types.ts';
import { DbToolError } from '../types.ts';
import { isPageableSql, paginateSql, classifySql, splitSql } from '../sql.ts';
import { assertUnpagedRows, slicePage, toJsonObject } from '../values.ts';

const QUERY_PAGE_SIZE = 200;
const EXPORT_PAGE_SIZE = 1000;
const INSPECT_LIMIT = 201;

function checkSignal(signal: AbortSignal): void {
  if (signal.aborted) throw new DbToolError('cancelled', 'SQLite operation cancelled.');
}

function rowsFromItems(items: unknown[], columns: string[]): RawQueryResult {
  return { columns, rows: items.map(item => toJsonObject(item)), rowsAffected: null };
}

function inspectItems(items: unknown[]): InspectionPage {
  return { items: items.slice(0, INSPECT_LIMIT - 1).map(item => toJsonObject(item)), truncated: items.length >= INSPECT_LIMIT };
}

export async function createSqliteSession(profile: DbProfile): Promise<DbSession> {
  if (!profile.path) throw new DbToolError('sqlite', 'SQLite path is missing.');
  const database = new DatabaseSync(profile.path, { readOnly: profile.readOnly, enableForeignKeyConstraints: true, timeout: 5000 });
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    database.close();
  };
  const runRead = <T>(signal: AbortSignal, run: () => T): T => {
    checkSignal(signal);
    database.exec('PRAGMA query_only = ON');
    try {
      const result = run();
      checkSignal(signal);
      return result;
    } finally {
      database.exec('PRAGMA query_only = OFF');
    }
  };
  return {
    engine: 'sqlite',
    async queryPage(sql: string, page: number, signal: AbortSignal): Promise<RawQueryResult> {
      const pageable = isPageableSql(sql);
      const statement = database.prepare(pageable ? paginateSql(sql, page, QUERY_PAGE_SIZE, QUERY_PAGE_SIZE + 1) : sql);
      const items = runRead(signal, () => statement.all());
      const columns = statement.columns().map(column => column.name);
      if (pageable) return rowsFromItems(items, columns);
      assertUnpagedRows(items.length);
      const window = slicePage(items, page, QUERY_PAGE_SIZE);
      return { columns, rows: window.rows.map(item => toJsonObject(item)), rowsAffected: null, truncated: window.truncated };
    },
    async exportRows(sql: string, page: number, signal: AbortSignal): Promise<{ columns: string[]; rows: JsonObject[]; rowsAffected: number | null; truncated: boolean }> {
      const pageable = isPageableSql(sql);
      const statement = database.prepare(pageable ? paginateSql(sql, page, EXPORT_PAGE_SIZE, EXPORT_PAGE_SIZE + 1) : sql);
      const items = runRead(signal, () => statement.all());
      const columns = statement.columns().map(column => column.name);
      if (pageable) {
        const rows = items.map(item => toJsonObject(item));
        return { columns, rows: rows.slice(0, EXPORT_PAGE_SIZE), rowsAffected: null, truncated: rows.length > EXPORT_PAGE_SIZE };
      }
      assertUnpagedRows(items.length);
      const window = slicePage(items, page, EXPORT_PAGE_SIZE);
      return { columns, rows: window.rows.map(item => toJsonObject(item)), rowsAffected: null, truncated: window.truncated };
    },
    async execute(sql: string, signal: AbortSignal): Promise<{ statements: DbStatementResult[]; rolledBack: boolean; transaction: DbExecuteResult['transaction'] }> {
      checkSignal(signal);
      const classification = classifySql(sql, false);
      if (classification.transactionControl) throw new DbToolError('transaction', 'Transaction control is managed by the db tool; remove BEGIN, COMMIT, ROLLBACK, or SAVEPOINT.');
      const statements = splitSql(sql, false);
      if (statements.length === 0) throw new DbToolError('sql', 'SQL is empty.');
      const runStatements = (): DbStatementResult[] => {
        const results: DbStatementResult[] = [];
        for (let index = 0; index < statements.length; index += 1) {
          checkSignal(signal);
          const statement = database.prepare(statements[index].sql);
          if (classification.canWrite) {
            const result = statement.run();
            results.push({ index, rowsAffected: Number(result.changes) });
          } else {
            statement.all();
            results.push({ index, rowsAffected: null });
          }
        }
        return results;
      };
      if (classification.canWrite && !classification.transactional) {
        database.exec(sql);
        return { statements: statements.map((_statement, index) => ({ index, rowsAffected: null })), rolledBack: false, transaction: 'none' };
      }
      if (classification.canWrite) {
        database.exec('BEGIN');
        try {
          const results = runStatements();
          checkSignal(signal);
          database.exec('COMMIT');
          return { statements: results, rolledBack: false, transaction: 'committed' };
        } catch (error) {
          try { database.exec('ROLLBACK'); } catch {}
          throw new DbToolError('sqlite', `Statement failed and the transaction was rolled back: ${error instanceof Error ? error.message : 'unknown error'}`);
        }
      }
      database.exec('PRAGMA query_only = ON');
      try {
        database.exec('BEGIN');
        try {
          const results = runStatements();
          checkSignal(signal);
          database.exec('COMMIT');
          return { statements: results, rolledBack: false, transaction: 'committed' };
        } catch (error) {
          try { database.exec('ROLLBACK'); } catch {}
          throw new DbToolError('sqlite', `Statement failed and the transaction was rolled back: ${error instanceof Error ? error.message : 'unknown error'}`);
        }
      } finally {
        database.exec('PRAGMA query_only = OFF');
      }
    },
    async inspect(target: InspectTarget, _schema: string | undefined, table: string | undefined, _pattern: string | undefined, _cursor: string | undefined, signal: AbortSignal): Promise<InspectionPage> {
      checkSignal(signal);
      if (target === 'keys') throw new DbToolError('inspect', 'Redis key inspection is only available for Redis profiles.');
      if ((target === 'columns' || target === 'indexes') && !table) throw new DbToolError('inspect', 'This inspection target requires table.');
      const tableName = table ?? '';
      const items = runRead(signal, () => {
        if (target === 'schemas') return database.prepare('PRAGMA database_list').all();
        if (target === 'tables') {
          return database.prepare("SELECT name, type, sql FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name LIMIT ?").all(INSPECT_LIMIT);
        }
        if (target === 'columns') {
          return database.prepare('SELECT * FROM pragma_table_info(?) ORDER BY cid LIMIT ?').all(tableName, INSPECT_LIMIT);
        }
        return database.prepare('SELECT * FROM pragma_index_list(?) ORDER BY seq LIMIT ?').all(tableName, INSPECT_LIMIT);
      });
      return inspectItems(items);
    },
    close,
  };
}
