import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createMysqlSession } from '../drivers/mysql.ts';
import { createPostgresSession } from '../drivers/postgres.ts';
import { createRedisSession } from '../drivers/redis.ts';
import { writeExport } from '../export.ts';
import { classifySql } from '../sql.ts';

const exec = promisify(execFile);
const enabled = process.env.PI_DB_INTEGRATION === '1';
const names: string[] = [];

async function docker(args: string[]): Promise<string> {
  const result = await exec('docker', args, { maxBuffer: 1024 * 1024 });
  return result.stdout.trim();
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

test('container integration', { skip: !enabled }, async () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const postgres = `pi-db-it-pg-${suffix}`;
  const mysql = `pi-db-it-my-${suffix}`;
  const redis = `pi-db-it-rd-${suffix}`;
  const signal = new AbortController().signal;
  try {
    await start(postgres, ['-e', 'POSTGRES_PASSWORD=pi_test_pw', '-e', 'POSTGRES_DB=pi_db', '-p', '127.0.0.1::5432', 'postgres:16-alpine']);
    await start(mysql, ['-e', 'MYSQL_ROOT_PASSWORD=pi_test_pw', '-e', 'MYSQL_DATABASE=pi_db', '-p', '127.0.0.1::3306', 'mysql:8.4']);
    await start(redis, ['-p', '127.0.0.1::6379', 'redis:7-alpine']);
    await waitFor(async () => (await exec('docker', ['exec', postgres, 'pg_isready', '-U', 'postgres', '-d', 'pi_db'])).stdout.includes('accepting connections'), 'Postgres');
    await waitFor(async () => (await exec('docker', ['exec', mysql, 'mysqladmin', 'ping', '-uroot', '-ppi_test_pw', '--silent'])).stdout.includes('mysqld is alive'), 'MySQL');
    await waitFor(async () => (await exec('docker', ['exec', redis, 'redis-cli', 'ping'])).stdout.trim() === 'PONG', 'Redis');

    const pg = await createPostgresSession({ name: 'pg', source: 'global', engine: 'postgres', host: '127.0.0.1', port: await port(postgres, 5432), database: 'pi_db', username: 'postgres', password: 'pi_test_pw', readOnly: false, idleTimeoutMinutes: 5 }, '127.0.0.1', await port(postgres, 5432), undefined);
    await pg.execute('DROP TABLE IF EXISTS t; CREATE TABLE t(id serial primary key, name text);', signal);
    await pg.execute("INSERT INTO t(name) VALUES ('a'), ('b');", signal);
    assert.deepEqual((await pg.queryPage('SELECT id, name FROM t ORDER BY id', 1, signal)).rows, [{ id: 1, name: 'a' }, { id: 2, name: 'b' }]);
    assert.equal((await pg.queryPage('SHOW server_version', 1, signal)).rows.length, 1);
    assert.equal((await pg.queryPage('EXPLAIN SELECT * FROM t', 1, signal)).rows.length > 0, true);
    assert.equal((await pg.inspect('tables', 'public', undefined, undefined, undefined, signal)).items.some(item => item.name === 't'), true);
    await assert.rejects(() => pg.execute("INSERT INTO t(name) VALUES ('c'); INSERT INTO missing VALUES (1);", signal), /rolled back/);
    assert.deepEqual((await pg.queryPage('SELECT count(*)::int AS n FROM t', 1, signal)).rows, [{ n: 2 }]);
    await pg.close();

    const my = await createMysqlSession({ name: 'my', source: 'global', engine: 'mysql', host: '127.0.0.1', port: await port(mysql, 3306), database: 'pi_db', username: 'root', password: 'pi_test_pw', readOnly: false, idleTimeoutMinutes: 5 }, '127.0.0.1', await port(mysql, 3306), undefined);
    await my.execute('DROP TABLE IF EXISTS t; CREATE TABLE t(id int auto_increment primary key, name varchar(50));', signal);
    await my.execute("INSERT INTO t(name) VALUES ('a'), ('b');", signal);
    assert.deepEqual((await my.queryPage('SELECT id, name FROM t ORDER BY id', 1, signal)).rows, [{ id: 1, name: 'a' }, { id: 2, name: 'b' }]);
    assert.equal((await my.queryPage('SHOW TABLES', 1, signal)).rows.length > 0, true);
    assert.equal((await my.queryPage('EXPLAIN SELECT * FROM t', 1, signal)).rows.length > 0, true);
    await my.execute('SELECT 1', signal);
    assert.equal((await my.inspect('tables', 'pi_db', undefined, undefined, undefined, signal)).items.some(item => item.name === 't'), true);
    await assert.rejects(() => my.execute("INSERT INTO t(name) VALUES ('c'); INSERT INTO missing VALUES (1);", signal), /rolled back/);
    assert.deepEqual((await my.queryPage('SELECT count(*) AS n FROM t', 1, signal)).rows, [{ n: 2 }]);
    await my.close();

    const rd = await createRedisSession({ name: 'rd', source: 'global', engine: 'redis', host: '127.0.0.1', port: await port(redis, 6379), database: 0, readOnly: false, idleTimeoutMinutes: 5 }, '127.0.0.1', await port(redis, 6379), undefined);
    await rd.execute('SET key value', signal);
    assert.deepEqual((await rd.queryPage('GET key', 1, signal)).rows, [{ value: 'value' }]);
    await assert.rejects(() => rd.queryPage('SET other x', 1, signal), /Read-only Redis query/);
    assert.deepEqual((await rd.inspect('keys', undefined, undefined, '*', undefined, signal)).items, [{ key: 'key' }]);
    await rd.close();

    const root = await mkdtemp(join(tmpdir(), 'pi-db-export-'));
    try {
      const path = join(root, 'rows.json');
      const bytes = await writeExport(path, 'json', ['id'], [{ id: 1 }], false, signal);
      assert.equal(bytes > 0, true);
      assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), [{ id: 1 }]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }

    assert.equal(classifySql('WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x').canWrite, true);
  } finally {
    await Promise.all(names.map(name => docker(['rm', '-f', name]).catch(() => '')));
  }
});
