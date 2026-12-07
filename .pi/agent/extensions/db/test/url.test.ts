import assert from 'node:assert/strict';
import test from 'node:test';
import { parseConnectionUrl } from '../url.ts';

test('parses JDBC and native network URLs with percent-decoded credentials', () => {
  const parsed = parseConnectionUrl('jdbc:postgresql://us%40er:p%40ss@localhost:5433/my%20db?ssl=true', 'url');
  assert.equal(parsed.engine, 'postgres');
  assert.equal(parsed.host, 'localhost');
  assert.equal(parsed.port, 5433);
  assert.equal(parsed.database, 'my db');
  assert.equal(parsed.username, 'us@er');
  assert.equal(parsed.password, 'p@ss');
  assert.equal(parsed.tlsRequested, true);
});

test('uses engine defaults and handles IPv6 hosts', () => {
  assert.equal(parseConnectionUrl('postgresql://app@db/app', 'url').port, undefined);
  assert.equal(parseConnectionUrl('mysql://app@db/app', 'url').engine, 'mysql');
  assert.equal(parseConnectionUrl('mariadb://app@db/app', 'url').engine, 'mysql');
  assert.equal(parseConnectionUrl('postgres://app@[::1]:5432/app', 'url').host, '::1');
});

test('parses Redis databases and rediss TLS', () => {
  const parsed = parseConnectionUrl('rediss://default:p%40ss@redis:6380/2', 'url');
  assert.equal(parsed.engine, 'redis');
  assert.equal(parsed.database, 2);
  assert.equal(parsed.username, 'default');
  assert.equal(parsed.password, 'p@ss');
  assert.equal(parsed.tlsRequested, true);
  assert.throws(() => parseConnectionUrl('redis://host/not-a-number', 'url'), /Redis database/);
  assert.throws(() => parseConnectionUrl('redis://host/65536', 'url'), /Redis database/);
});

test('parses absolute SQLite URLs', () => {
  const parsed = parseConnectionUrl('sqlite:///home/me/data%20file.sqlite', 'url');
  assert.equal(parsed.engine, 'sqlite');
  assert.equal(parsed.path, '/home/me/data file.sqlite');
  assert.throws(() => parseConnectionUrl('sqlite:relative.sqlite', 'url'), /absolute path/);
  assert.throws(() => parseConnectionUrl('sqlite://host/path.sqlite', 'url'), /cannot include a host/);
  assert.throws(() => parseConnectionUrl('sqlite:///home/me/data.sqlite?mode=ro', 'url'), /query parameters/);
});

test('rejects unsupported or ambiguous URL forms', () => {
  assert.throws(() => parseConnectionUrl('oracle://host/db', 'url'), /unsupported scheme/);
  assert.throws(() => parseConnectionUrl('postgresql:///db', 'url'), /requires a host/);
  assert.throws(() => parseConnectionUrl('postgresql://app@db/app#fragment', 'url'), /fragment/);
  assert.throws(() => parseConnectionUrl(' postgresql://app@db/app', 'url'), /whitespace/);
  assert.throws(() => parseConnectionUrl('postgresql://app%ZZ@db/app', 'url'), /percent encoding/);
  assert.throws(() => parseConnectionUrl('postgresql://app@db/app?sslmode=require', 'url'), /unsupported query parameter/);
  assert.throws(() => parseConnectionUrl('postgresql://app@db/app?ssl=true&ssl=false', 'url'), /repeats query parameter/);
  assert.throws(() => parseConnectionUrl('postgresql://app@db/app?ssl=yes', 'url'), /must be true or false/);
  assert.throws(() => parseConnectionUrl('rediss://app@db/0?ssl=false', 'url'), /conflicting TLS/);
});
