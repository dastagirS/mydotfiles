import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile, execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ExtensionAPI, ExtensionContext, Theme } from '@earendil-works/pi-coding-agent';
import type { Component, KeybindingsManager, TUI } from '@earendil-works/pi-tui';
import { createMysqlSession } from '../drivers/mysql.ts';
import { createPostgresSession } from '../drivers/postgres.ts';
import { createRedisSession } from '../drivers/redis.ts';
import dbExtension from '../index.ts';

const exec = promisify(execFile);
const enabled = process.env.PI_DB_SECURITY === '1';
const names: string[] = [];

async function docker(args: string[]): Promise<string> {
  return (await exec('docker', args, { maxBuffer: 1024 * 1024 })).stdout.trim();
}

async function start(name: string, args: string[]): Promise<void> {
  names.push(name);
  await docker(['run', '-d', '--rm', '--name', name, ...args]);
}

async function port(name: string, containerPort: number): Promise<number> {
  const output = await docker(['port', name, `${containerPort}/tcp`]);
  const match = /:(\d+)$/.exec(output);
  if (!match) throw new Error(`No published port for ${name}: ${output}`);
  return Number(match[1]);
}

async function waitFor(check: () => Promise<boolean>, label: string): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      if (await check()) return;
    } catch {
    }
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

interface CapturedTool {
  execute: (toolCallId: string, parameters: unknown, signal: AbortSignal | undefined, onUpdate: unknown, ctx: ExtensionContext) => Promise<unknown>;
}

function fakeContext(root: string, decision: 'approve' | 'deny', approvals: string[]): ExtensionContext {
  const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text, bold: (text: string) => text, getBgAnsi: (_color: string) => '\u001b[48;5;236m' } as unknown as Theme;
  const tui = { terminal: { rows: 30 }, requestRender: () => undefined } as unknown as TUI;
  const keybindings = {
    matches: (data: string, binding: string) => (binding === 'tui.select.cancel' && data === '\u001b') || (binding === 'tui.select.confirm' && data === '\r'),
  } as unknown as KeybindingsManager;
  const custom = (factory: (tui: TUI, theme: Theme, keybindings: KeybindingsManager, done: (value: boolean) => void) => Component): Promise<boolean> => {
    return new Promise(resolve => {
      approvals.push('approval');
      const component = factory(tui, theme, keybindings, resolve);
      component.render(80);
      component.handleInput?.(decision === 'approve' ? '\t' : '\u001b');
      if (decision === 'approve') component.handleInput?.('\r');
    });
  };
  return {
    cwd: root,
    mode: 'tui',
    hasUI: true,
    isProjectTrusted: () => false,
    ui: { custom, notify: () => undefined },
  } as unknown as ExtensionContext;
}

test('database security matrix', { skip: !enabled }, async () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const postgres = `pi-db-sec-pg-${suffix}`;
  const mysql = `pi-db-sec-my-${suffix}`;
  const redis = `pi-db-sec-rd-${suffix}`;
  const root = await mkdtemp(join(tmpdir(), 'pi-db-security-int-'));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  let shutdown: (() => Promise<void>) | undefined;
  const signal = new AbortController().signal;
  try {
    await start(postgres, ['-e', 'POSTGRES_PASSWORD=pi_test_pw', '-e', 'POSTGRES_DB=pi_db', '-p', '127.0.0.1::5432', 'postgres:16-alpine']);
    await start(mysql, ['-e', 'MYSQL_ROOT_PASSWORD=pi_test_pw', '-e', 'MYSQL_DATABASE=pi_db', '-p', '127.0.0.1::3306', 'mysql:8.4']);
    await start(redis, ['-p', '127.0.0.1::6379', 'redis:7-alpine']);
    await waitFor(async () => (await exec('docker', ['exec', postgres, 'pg_isready', '-U', 'postgres', '-d', 'pi_db'])).stdout.includes('accepting connections'), 'Postgres');
    await waitFor(async () => (await exec('docker', ['exec', mysql, 'mysqladmin', 'ping', '-uroot', '-ppi_test_pw', '--silent'])).stdout.includes('mysqld is alive'), 'MySQL');
    await waitFor(async () => (await exec('docker', ['exec', redis, 'redis-cli', 'ping'])).stdout.trim() === 'PONG', 'Redis');
    const pgPort = await port(postgres, 5432);
    const myPort = await port(mysql, 3306);
    const rdPort = await port(redis, 6379);

    const pg = await createPostgresSession({ name: 'pg_setup', source: 'global', engine: 'postgres', host: '127.0.0.1', port: pgPort, database: 'pi_db', username: 'postgres', password: 'pi_test_pw', readOnly: false, idleTimeoutMinutes: 2 }, '127.0.0.1', pgPort, undefined);
    await pg.execute("DROP TABLE IF EXISTS guard; CREATE TABLE guard(id serial primary key, note text); DROP SEQUENCE IF EXISTS guard_seq; CREATE SEQUENCE guard_seq; CREATE OR REPLACE FUNCTION guarded_write() RETURNS int LANGUAGE plpgsql AS $$ BEGIN INSERT INTO guard(note) VALUES ('function'); RETURN 1; END $$;", signal);
    const my = await createMysqlSession({ name: 'my_setup', source: 'global', engine: 'mysql', host: '127.0.0.1', port: myPort, database: 'pi_db', username: 'root', password: 'pi_test_pw', readOnly: false, idleTimeoutMinutes: 2 }, '127.0.0.1', myPort, undefined);
    await my.execute('DROP TABLE IF EXISTS guard; CREATE TABLE guard(id int auto_increment primary key, note varchar(50));', signal);
    execFileSync('docker', ['exec', '-i', mysql, 'mysql', '-uroot', '-ppi_test_pw', 'pi_db'], { input: "SET GLOBAL log_bin_trust_function_creators = 1;\nDROP FUNCTION IF EXISTS guarded_write;\nDELIMITER //\nCREATE FUNCTION guarded_write() RETURNS INT MODIFIES SQL DATA\nBEGIN\n  INSERT INTO guard(note) VALUES ('function');\n  RETURN 1;\nEND//\nDELIMITER ;\n" });
    const rd = await createRedisSession({ name: 'rd_setup', source: 'global', engine: 'redis', host: '127.0.0.1', port: rdPort, database: 0, readOnly: false, idleTimeoutMinutes: 2 }, '127.0.0.1', rdPort, undefined);
    await rd.execute('DEL guard', signal);

    await mkdir(join(root, 'db'), { recursive: true });
    const configPath = join(root, 'db', 'config.json');
    await writeFile(configPath, JSON.stringify({ profiles: {
      pg_ro: { engine: 'postgres', host: '127.0.0.1', port: pgPort, database: 'pi_db', username: 'postgres', password: 'pi_test_pw', readOnly: true, idleTimeoutMinutes: 2 },
      pg_rw: { engine: 'postgres', host: '127.0.0.1', port: pgPort, database: 'pi_db', username: 'postgres', password: 'pi_test_pw', readOnly: false, idleTimeoutMinutes: 2 },
      my_ro: { engine: 'mysql', host: '127.0.0.1', port: myPort, database: 'pi_db', username: 'root', password: 'pi_test_pw', readOnly: true, idleTimeoutMinutes: 2 },
      my_rw: { engine: 'mysql', host: '127.0.0.1', port: myPort, database: 'pi_db', username: 'root', password: 'pi_test_pw', readOnly: false, idleTimeoutMinutes: 2 },
      rd_ro: { engine: 'redis', host: '127.0.0.1', port: rdPort, database: 0, readOnly: true, idleTimeoutMinutes: 2 },
      rd_rw: { engine: 'redis', host: '127.0.0.1', port: rdPort, database: 0, readOnly: false, idleTimeoutMinutes: 2 },
    } }), { mode: 0o600 });
    await chmod(configPath, 0o600);

    let tool: CapturedTool | undefined;
    const api = {
      registerTool: (definition: CapturedTool) => { tool = definition; },
      registerCommand: () => undefined,
      on: (event: string, handler: () => Promise<void>) => { if (event === 'session_shutdown') shutdown = handler; },
    } as unknown as ExtensionAPI;
    dbExtension(api);
    assert.ok(tool);
    const run = async (profile: string, action: string, sql: string, decision: 'approve' | 'deny'): Promise<{ approvals: string[]; error?: string }> => {
      const approvals: string[] = [];
      try {
        await tool?.execute('sec', { action, profile, sql }, signal, undefined, fakeContext(root, decision, approvals));
        return { approvals };
      } catch (error) {
        return { approvals, error: error instanceof Error ? error.message : String(error) };
      }
    };
    const pgCount = async (): Promise<number> => Number((await pg.queryPage('SELECT count(*)::int AS n FROM guard', 1, signal)).rows[0]?.n);
    const myCount = async (): Promise<number> => Number((await my.queryPage('SELECT count(*) AS n FROM guard', 1, signal)).rows[0]?.n);

    const pgNextvalRo = await run('pg_ro', 'execute', "SELECT nextval('guard_seq')", 'approve');
    assert.match(pgNextvalRo.error ?? '', /read-only transaction/);
    assert.deepEqual(pgNextvalRo.approvals, []);
    const pgNextvalRw = await run('pg_rw', 'execute', "SELECT nextval('guard_seq')", 'approve');
    assert.match(pgNextvalRw.error ?? '', /read-only transaction/);
    assert.deepEqual(pgNextvalRw.approvals, []);
    assert.deepEqual((await pg.queryPage('SELECT last_value::int AS last_value, is_called FROM guard_seq', 1, signal)).rows, [{ last_value: 1, is_called: false }]);

    const pgFunctionRo = await run('pg_ro', 'execute', 'SELECT guarded_write()', 'approve');
    assert.match(pgFunctionRo.error ?? '', /read-only transaction/);
    assert.deepEqual(pgFunctionRo.approvals, []);
    const pgFunctionRw = await run('pg_rw', 'execute', 'SELECT guarded_write()', 'approve');
    assert.match(pgFunctionRw.error ?? '', /read-only transaction/);
    assert.deepEqual(pgFunctionRw.approvals, []);
    assert.equal(await pgCount(), 0);

    for (const sql of ['DELETE FROM guard', 'WITH x AS (DELETE FROM guard RETURNING *) SELECT * FROM x', 'SELECT * FROM guard FOR UPDATE', 'EXPLAIN ANALYZE SELECT * FROM guard', 'CREATE TABLE should_not_exist(id int)', "SELECT setval('guard_seq', 42)", 'VACUUM guard']) {
      const result = await run('pg_ro', 'execute', sql, 'approve');
      assert.match(result.error ?? '', /read-only/, sql);
      assert.deepEqual(result.approvals, [], sql);
    }
    assert.equal(await pgCount(), 0);
    assert.match((await run('pg_ro', 'query', 'DELETE FROM guard', 'approve')).error ?? '', /write tokens/);
    assert.match((await run('pg_ro', 'export', 'DELETE FROM guard', 'approve')).error ?? '', /write tokens/);
    for (const sql of ["SELECT nextval('guard_seq')", 'SELECT guarded_write()', 'SELECT lo_create(0)']) {
      const query = await run('pg_ro', 'query', sql, 'approve');
      assert.match(query.error ?? '', /read-only transaction/, sql);
      assert.deepEqual(query.approvals, [], sql);
      const exported = await run('pg_ro', 'export', sql, 'approve');
      assert.match(exported.error ?? '', /read-only transaction/, sql);
      assert.deepEqual(exported.approvals, [], sql);
    }
    assert.deepEqual((await pg.queryPage('SELECT last_value::int AS last_value, is_called FROM guard_seq', 1, signal)).rows, [{ last_value: 1, is_called: false }]);
    assert.equal(await pgCount(), 0);

    const pgDenied = await run('pg_rw', 'execute', "INSERT INTO guard(note) VALUES ('denied')", 'deny');
    assert.match(pgDenied.error ?? '', /denied/);
    assert.equal(pgDenied.approvals.length, 1);
    assert.equal(await pgCount(), 0);
    const pgAllowed = await run('pg_rw', 'execute', "INSERT INTO guard(note) VALUES ('allowed')", 'approve');
    assert.equal(pgAllowed.error, undefined);
    assert.equal(pgAllowed.approvals.length, 1);
    assert.equal(await pgCount(), 1);
    assert.equal((await run('pg_rw', 'execute', 'SELECT count(*) FROM guard', 'approve')).approvals.length, 0);

    const myFunctionRo = await run('my_ro', 'execute', 'SELECT guarded_write()', 'approve');
    assert.match(myFunctionRo.error ?? '', /READ ONLY|read-only/);
    assert.deepEqual(myFunctionRo.approvals, []);
    const myFunctionRw = await run('my_rw', 'execute', 'SELECT guarded_write()', 'approve');
    assert.match(myFunctionRw.error ?? '', /READ ONLY|read-only/);
    assert.deepEqual(myFunctionRw.approvals, []);
    assert.equal(await myCount(), 0);
    for (const sql of ['DELETE FROM guard', 'SELECT * FROM guard FOR UPDATE', 'SELECT 1 /*!50000 ; DELETE FROM guard */', 'CREATE TABLE should_not_exist(id int)', 'WITH x AS (SELECT 1) DELETE FROM guard']) {
      const result = await run('my_ro', 'execute', sql, 'approve');
      assert.match(result.error ?? '', /read-only/, sql);
      assert.deepEqual(result.approvals, [], sql);
    }
    assert.match((await run('my_ro', 'query', 'DELETE FROM guard', 'approve')).error ?? '', /write tokens/);
    for (const sql of ['SELECT guarded_write()', 'SELECT 1 /*!50000 ; DELETE FROM guard */']) {
      const query = await run('my_ro', 'query', sql, 'approve');
      assert.match(query.error ?? '', /READ ONLY|read-only|write tokens/, sql);
      assert.deepEqual(query.approvals, [], sql);
    }
    assert.equal(await myCount(), 0);
    const myDenied = await run('my_rw', 'execute', "INSERT INTO guard(note) VALUES ('denied')", 'deny');
    assert.match(myDenied.error ?? '', /denied/);
    assert.equal(myDenied.approvals.length, 1);
    assert.equal(await myCount(), 0);
    const myAllowed = await run('my_rw', 'execute', "INSERT INTO guard(note) VALUES ('allowed')", 'approve');
    assert.equal(myAllowed.error, undefined);
    assert.equal(myAllowed.approvals.length, 1);
    assert.equal(await myCount(), 1);

    assert.match((await run('rd_ro', 'execute', 'SET guard value', 'approve')).error ?? '', /read-only/);
    assert.deepEqual((await rd.queryPage('GET guard', 1, signal)).rows, [{ value: null }]);
    const rdDenied = await run('rd_rw', 'execute', 'SET guard value', 'deny');
    assert.match(rdDenied.error ?? '', /denied/);
    assert.equal(rdDenied.approvals.length, 1);
    assert.deepEqual((await rd.queryPage('GET guard', 1, signal)).rows, [{ value: null }]);
    const rdAllowed = await run('rd_rw', 'execute', 'SET guard value', 'approve');
    assert.equal(rdAllowed.error, undefined);
    assert.equal(rdAllowed.approvals.length, 1);
    assert.deepEqual((await rd.queryPage('GET guard', 1, signal)).rows, [{ value: 'value' }]);
    for (const command of ['EVAL "return 1" 0', 'MULTI', 'SELECT 1', 'CONFIG GET *', 'KEYS *']) {
      const result = await run('rd_rw', 'execute', command, 'approve');
      assert.match(result.error ?? '', /denied/);
      assert.deepEqual(result.approvals, []);
    }
    assert.match((await run('rd_ro', 'query', 'SET guard other', 'approve')).error ?? '', /write tokens|Read-only query rejected Redis command/);

    await pg.close();
    await my.close();
    await rd.close();
    await shutdown?.();
  } finally {
    await Promise.all(names.map(name => docker(['rm', '-f', name]).catch(() => '')));
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  }
});
