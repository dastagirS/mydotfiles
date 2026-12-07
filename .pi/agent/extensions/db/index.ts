import { Type } from 'typebox';
import { getAgentDir, type ExtensionAPI, type ExtensionContext, type ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import { showApproval } from './approval.ts';
import { classifyRedis, classifySql, queryStatement, redisCommand } from './sql.ts';
import { exportPath, writeExport } from './export.ts';
import { DbManager } from './manager.ts';
import type { DbEngine, DbExecuteResult, DbExportResult, DbInspectResult, DbProfile, DbQueryResult, DbResult, ExportFormat, InspectTarget, JsonValue } from './types.ts';
import { DbToolError } from './types.ts';
import { capRows } from './values.ts';

const QUERY_PAGE_SIZE = 200;
const EXPORT_PAGE_SIZE = 1000;
const SQL_CHARACTERS_MAX = 256 * 1024;
const PAGE_MAX = 1_000_000;
const PROFILE_NAME_MAX = 64;
const TARGET_NAME_MAX = 256;

const dbParameters = Type.Object({
  action: Type.Union([Type.Literal('query'), Type.Literal('execute'), Type.Literal('export'), Type.Literal('inspect')]),
  profile: Type.String({ minLength: 1, maxLength: PROFILE_NAME_MAX }),
  sql: Type.Optional(Type.String({ minLength: 1, maxLength: SQL_CHARACTERS_MAX })),
  page: Type.Optional(Type.Integer({ minimum: 1, maximum: PAGE_MAX })),
  format: Type.Optional(Type.Union([Type.Literal('csv'), Type.Literal('json')])),
  path: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
  overwrite: Type.Optional(Type.Boolean()),
  target: Type.Optional(Type.Union([Type.Literal('schemas'), Type.Literal('tables'), Type.Literal('columns'), Type.Literal('indexes'), Type.Literal('keys')])),
  schema: Type.Optional(Type.String({ minLength: 1, maxLength: TARGET_NAME_MAX })),
  table: Type.Optional(Type.String({ minLength: 1, maxLength: TARGET_NAME_MAX })),
  pattern: Type.Optional(Type.String({ minLength: 1, maxLength: TARGET_NAME_MAX })),
  cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
}, { additionalProperties: false });

const dbOutput = Type.Object({
  action: Type.String(),
  profile: Type.String(),
  engine: Type.String(),
  columns: Type.Optional(Type.Array(Type.String())),
  rows: Type.Optional(Type.Array(Type.Unknown())),
  page: Type.Optional(Type.Integer()),
  pageSize: Type.Optional(Type.Integer()),
  rowsReturned: Type.Optional(Type.Integer()),
  truncated: Type.Optional(Type.Boolean()),
  bytes: Type.Optional(Type.Integer()),
  statements: Type.Optional(Type.Array(Type.Object({
    index: Type.Integer(),
    rowsAffected: Type.Union([Type.Integer(), Type.Null()]),
  }))),
  rowsAffected: Type.Optional(Type.Integer()),
  rolledBack: Type.Optional(Type.Boolean()),
  transaction: Type.Optional(Type.String()),
  path: Type.Optional(Type.String()),
  format: Type.Optional(Type.String()),
  target: Type.Optional(Type.String()),
  items: Type.Optional(Type.Array(Type.Unknown())),
  shown: Type.Optional(Type.Integer()),
  cursor: Type.Optional(Type.String()),
}, { additionalProperties: false });

const NEVER_ABORTED = new AbortController().signal;

function signalOf(signal: AbortSignal | undefined): AbortSignal {
  return signal ?? NEVER_ABORTED;
}

function structured(result: DbResult): JsonValue {
  return JSON.parse(JSON.stringify(result)) as JsonValue;
}

function targetOf(profile: DbProfile): string {
  if (profile.engine === 'sqlite') return profile.path ?? '';
  const base = `${profile.host ?? ''}:${profile.port ?? ''}`;
  return profile.sshProfile ? `${base} via ${profile.sshProfile}` : base;
}

function isInspectTarget(value: string): value is InspectTarget {
  return value === 'schemas' || value === 'tables' || value === 'columns' || value === 'indexes' || value === 'keys';
}

function isExportFormat(value: string): value is ExportFormat {
  return value === 'csv' || value === 'json';
}

function assertNoInspectFields(parameters: { target?: string; schema?: string; table?: string; pattern?: string; cursor?: string }): void {
  if (parameters.target !== undefined || parameters.schema !== undefined || parameters.table !== undefined || parameters.pattern !== undefined || parameters.cursor !== undefined) {
    throw new DbToolError('arguments', 'Inspection fields apply only to inspect.');
  }
}

function assertNoExportFields(parameters: { format?: string; path?: string; overwrite?: boolean }): void {
  if (parameters.format !== undefined || parameters.path !== undefined || parameters.overwrite !== undefined) {
    throw new DbToolError('arguments', 'Export fields apply only to export.');
  }
}

function scriptClassification(engine: DbEngine, sql: string): { canWrite: boolean; writeWords: string[]; nonTransactional: boolean; transactionControl: boolean } {
  if (engine === 'redis') {
    const command = redisCommand(sql);
    const classification = classifyRedis(command);
    if (classification.denied) throw new DbToolError('permission', `Redis command ${command.command} is denied.`);
    return { canWrite: classification.writeCommand, writeWords: [command.command], nonTransactional: true, transactionControl: false };
  }
  const classification = classifySql(sql, engine === 'mysql', engine === 'postgres');
  return classification;
}

async function queryAction(manager: DbManager, profileName: string, sql: string, page: number, ctx: ExtensionToolContext, signal: AbortSignal): Promise<DbQueryResult> {
  return await manager.run(profileName, ctx, async (session, profile) => {
    let statement = sql;
    if (profile.engine === 'redis') {
      const command = redisCommand(sql);
      const classification = classifyRedis(command);
      if (classification.denied) throw new DbToolError('permission', `Redis command ${command.command} is denied.`);
      if (classification.writeCommand) throw new DbToolError('permission', `Read-only query rejected Redis command ${command.command}.`);
    } else {
      statement = queryStatement(sql, profile.engine === 'mysql', profile.engine === 'postgres');
    }
    const raw = await session.queryPage(statement, page, signal);
    const capped = capRows(raw.columns, raw.rows, QUERY_PAGE_SIZE);
    return {
      action: 'query',
      profile: profile.name,
      engine: profile.engine,
      columns: raw.columns,
      rows: capped.rows,
      page,
      pageSize: QUERY_PAGE_SIZE,
      rowsReturned: capped.rows.length,
      truncated: capped.truncated || raw.truncated === true,
      bytes: capped.bytes,
    };
  });
}

async function executeAction(manager: DbManager, profileName: string, sql: string, ctx: ExtensionToolContext, signal: AbortSignal): Promise<DbExecuteResult> {
  return await manager.run(profileName, ctx, async (session, profile) => {
    const classification = scriptClassification(profile.engine, sql);
    if (classification.transactionControl) throw new DbToolError('transaction', 'Transaction control is managed by the db tool; remove BEGIN, COMMIT, ROLLBACK, or SAVEPOINT.');
    if (classification.canWrite && profile.readOnly) throw new DbToolError('permission', `Profile ${profile.name} is read-only.`);
    if (classification.canWrite) {
      const warning = profile.engine === 'redis'
        ? 'Redis has no transaction; this command takes effect immediately after approval.'
        : classification.nonTransactional
          ? 'This script contains DDL or non-transactional statements; earlier changes may not roll back.'
          : undefined;
      const approved = await showApproval(ctx, {
        profile: profile.name,
        engine: profile.engine,
        source: profile.source,
        target: targetOf(profile),
        sql,
        writeWords: classification.writeWords,
        transactionWarning: warning,
      });
      if (!approved) throw new DbToolError('permission', 'Write denied. Nothing was executed.');
    }
    const result = await session.execute(sql, signal);
    const rowsAffected = result.statements.reduce((total, statement) => total + (statement.rowsAffected ?? 0), 0);
    return {
      action: 'execute',
      profile: profile.name,
      engine: profile.engine,
      statements: result.statements,
      rowsAffected,
      rolledBack: result.rolledBack,
      transaction: result.transaction,
    };
  });
}

async function exportAction(manager: DbManager, profileName: string, sql: string, page: number, format: ExportFormat, requestedPath: string | undefined, overwrite: boolean, ctx: ExtensionToolContext, signal: AbortSignal): Promise<DbExportResult> {
  return await manager.run(profileName, ctx, async (session, profile) => {
    let statement = sql;
    if (profile.engine === 'redis') {
      const command = redisCommand(sql);
      const classification = classifyRedis(command);
      if (classification.denied) throw new DbToolError('permission', `Redis command ${command.command} is denied.`);
      if (classification.writeCommand) throw new DbToolError('permission', `Export rejected Redis command ${command.command}.`);
    } else {
      statement = queryStatement(sql, profile.engine === 'mysql', profile.engine === 'postgres');
    }
    const raw = await session.exportRows(statement, page, signal);
    const path = exportPath(ctx.cwd, profile.name, page, format, requestedPath);
    const bytes = await writeExport(path, format, raw.columns, raw.rows, overwrite, signal);
    return {
      action: 'export',
      profile: profile.name,
      engine: profile.engine,
      path,
      format,
      page,
      pageSize: EXPORT_PAGE_SIZE,
      rowsReturned: raw.rows.length,
      truncated: raw.truncated,
      bytes,
    };
  });
}

async function inspectAction(manager: DbManager, profileName: string, target: InspectTarget, schema: string | undefined, table: string | undefined, pattern: string | undefined, cursor: string | undefined, ctx: ExtensionToolContext, signal: AbortSignal): Promise<DbInspectResult> {
  return await manager.run(profileName, ctx, async (session, profile) => {
    const result = await session.inspect(target, schema, table, pattern, cursor, signal);
    return {
      action: 'inspect',
      profile: profile.name,
      engine: profile.engine,
      target,
      items: result.items,
      shown: result.items.length,
      truncated: result.truncated,
      cursor: result.cursor,
    };
  });
}

function summarizeList(views: Awaited<ReturnType<DbManager['list']>>): string {
  if (views.length === 0) return 'No database profiles configured.';
  return views.map(view => `${view.profile}  ${view.engine}  ${view.readOnly ? 'read-only' : 'writable'}  ${view.source}  ${view.host}${view.sshProfile ? `  ssh:${view.sshProfile}` : ''}`).join('\n');
}

function summarizeStatus(views: Awaited<ReturnType<DbManager['list']>>): string {
  if (views.length === 0) return 'No database profiles configured.';
  return views.map(view => {
    const idle = view.lastUsedAt === null ? 'never used' : `${Math.max(0, Math.round((Date.now() - view.lastUsedAt) / 1000))}s ago`;
    return `${view.profile}  ${view.connected ? 'connected' : 'disconnected'}  ${view.busy} in flight  last used ${idle}`;
  }).join('\n');
}

function parseDbCommand(args: string): { action: 'list' | 'status' | 'disconnect'; name?: string } {
  const parts = args.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0 || parts[0] === 'status') return { action: 'status' };
  if (parts[0] === 'list') {
    if (parts.length !== 1) throw new DbToolError('command', 'Usage: /db list');
    return { action: 'list' };
  }
  if (parts[0] === 'disconnect') {
    if (parts.length !== 2) throw new DbToolError('command', 'Usage: /db disconnect <profile>');
    return { action: 'disconnect', name: parts[1] };
  }
  throw new DbToolError('command', 'Usage: /db list | /db status | /db disconnect <profile>');
}

export default function dbExtension(pi: ExtensionAPI): void {
  const manager = new DbManager(getAgentDir());

  pi.registerTool({
    name: 'db',
    label: 'Database',
    description: 'Query configured databases. Codemode-only. Profiles are named in Pi config; never supply a host, credential, or arbitrary connection. action=query runs one read statement and returns fixed 200-row pages. action=execute runs a SQL script; any write requires an approval modal. action=export writes one fixed 1,000-row page to CSV or JSON. action=inspect lists schemas, tables, columns, indexes, or Redis keys. Read-only profiles reject writes. There is no limit/offset parameter; page size is fixed.',
    parameters: dbParameters,
    outputSchema: dbOutput,
    exposure: 'codemode',
    executionMode: 'sequential',
    async execute(_toolCallId, parameters, signal, _onUpdate, ctx) {
      try {
        if (!ctx) throw new DbToolError('session', 'Database tool requires a Pi session.');
        const activeSignal = signalOf(signal);
        const action = parameters.action;
        if (parameters.profile.length > PROFILE_NAME_MAX) throw new DbToolError('arguments', 'Profile name is too long.');
        if (action === 'query') {
          if (!parameters.sql) throw new DbToolError('arguments', 'query requires sql.');
          assertNoInspectFields(parameters);
          assertNoExportFields(parameters);
          if (parameters.overwrite !== undefined) throw new DbToolError('arguments', 'query does not accept overwrite.');
          const page = parameters.page ?? 1;
          const result = await queryAction(manager, parameters.profile, parameters.sql, page, ctx, activeSignal);
          return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result, structuredContent: structured(result) };
        }
        if (action === 'execute') {
          if (!parameters.sql) throw new DbToolError('arguments', 'execute requires sql.');
          if (parameters.page !== undefined || parameters.format !== undefined || parameters.path !== undefined || parameters.overwrite !== undefined) {
            throw new DbToolError('arguments', 'execute does not accept pagination or export fields.');
          }
          assertNoInspectFields(parameters);
          const result = await executeAction(manager, parameters.profile, parameters.sql, ctx, activeSignal);
          return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result, structuredContent: structured(result) };
        }
        if (action === 'export') {
          if (!parameters.sql) throw new DbToolError('arguments', 'export requires sql.');
          if (parameters.target !== undefined || parameters.schema !== undefined || parameters.table !== undefined || parameters.pattern !== undefined || parameters.cursor !== undefined) {
            throw new DbToolError('arguments', 'export does not accept inspection fields.');
          }
          const format = parameters.format ?? 'csv';
          if (!isExportFormat(format)) throw new DbToolError('arguments', 'format must be csv or json.');
          const result = await exportAction(manager, parameters.profile, parameters.sql, parameters.page ?? 1, format, parameters.path, parameters.overwrite ?? false, ctx, activeSignal);
          return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result, structuredContent: structured(result) };
        }
        if (parameters.sql !== undefined || parameters.page !== undefined || parameters.format !== undefined || parameters.path !== undefined || parameters.overwrite !== undefined) {
          throw new DbToolError('arguments', 'inspect does not accept sql, page, or export fields.');
        }
        if (parameters.target === undefined) throw new DbToolError('arguments', 'inspect requires target.');
        if (!isInspectTarget(parameters.target)) throw new DbToolError('arguments', 'Unknown inspect target.');
        if (parameters.cursor !== undefined && parameters.target !== 'keys') throw new DbToolError('arguments', 'cursor applies only to Redis keys.');
        if (parameters.pattern !== undefined && parameters.target !== 'keys') throw new DbToolError('arguments', 'pattern applies only to Redis keys.');
        const result = await inspectAction(manager, parameters.profile, parameters.target, parameters.schema, parameters.table, parameters.pattern, parameters.cursor, ctx, activeSignal);
        return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result, structuredContent: structured(result) };
      } catch (error) {
        throw new Error(`Database: ${error instanceof Error ? error.message : 'operation failed'}`);
      }
    },
  });

  pi.registerCommand('db', {
    description: 'List, inspect status, or disconnect configured database profiles',
    getArgumentCompletions: (prefix: string) => {
      const items = ['list', 'status', 'disconnect'].map(value => ({ value, label: value }));
      return items.filter(item => item.value.startsWith(prefix));
    },
    handler: async (args: string | undefined, ctx: ExtensionContext) => {
      try {
        const command = parseDbCommand(args ?? '');
        if (command.action === 'list') {
          ctx.ui.notify(summarizeList(await manager.list(ctx)), 'info');
          return;
        }
        if (command.action === 'status') {
          ctx.ui.notify(summarizeStatus(await manager.list(ctx)), 'info');
          return;
        }
        if (command.name === undefined) throw new DbToolError('command', 'Usage: /db disconnect <profile>');
        const disconnected = await manager.disconnect(command.name);
        ctx.ui.notify(disconnected ? `Disconnected ${command.name}.` : `${command.name} is not connected.`, 'info');
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : 'Database command failed.', 'error');
      }
    },
  });

  pi.on('session_shutdown', async () => {
    await manager.shutdown();
  });
}
