import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyRedis, classifySql, isPageableSql, paginateSql, queryStatement, redisCommand, splitSql } from '../sql.ts';

test('detects writes outside strings and comments', () => {
  assert.equal(classifySql("SELECT 'DROP TABLE x' AS text -- DELETE\n").canWrite, false);
  assert.equal(classifySql("SELECT 1 /* ; INSERT INTO x */").canWrite, false);
  assert.equal(classifySql('SELECT 1; DROP TABLE x').canWrite, true);
  assert.deepEqual(classifySql('SELECT 1; DROP TABLE x').writeWords.sort(), ['DROP']);
});

test('treats read-only CTE and pragma statements conservatively', () => {
  assert.equal(classifySql('WITH x AS (SELECT 1) SELECT * FROM x').canWrite, false);
  assert.equal(classifySql('WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x').canWrite, true);
  assert.equal(classifySql('SHOW CREATE TABLE t').canWrite, false);
  assert.equal(classifySql('DESCRIBE delete').canWrite, false);
  assert.equal(classifySql('PRAGMA table_info(users)').canWrite, false);
  assert.equal(classifySql('PRAGMA journal_mode = WAL').canWrite, true);
  assert.equal(classifySql('PRAGMA query_only = OFF').canWrite, true);
});

test('classifies EXPLAIN ANALYZE as a write but keeps plain EXPLAIN read-only', () => {
  assert.equal(classifySql('EXPLAIN ANALYZE SELECT 1').canWrite, true);
  assert.equal(classifySql('EXPLAIN SELECT 1').canWrite, false);
  assert.equal(classifySql('EXPLAIN ANALYZE INSERT INTO t VALUES (1)').canWrite, true);
});

test('rejects transaction control and non-transactional scripts', () => {
  assert.equal(classifySql('BEGIN; SELECT 1; COMMIT').transactionControl, true);
  assert.equal(classifySql('END').transactionControl, true);
  assert.equal(classifySql('SET TRANSACTION READ ONLY').transactionControl, true);
  assert.equal(classifySql('CREATE TABLE t(id int)').nonTransactional, true);
  assert.equal(classifySql('PRAGMA journal_mode = WAL').nonTransactional, true);
});

test('treats MySQL executable comments as writes', () => {
  assert.equal(classifySql('SELECT 1 /*!50000 ; DROP TABLE t */', true).canWrite, true);
  assert.equal(classifySql('SELECT 1 /*!50000 ; DROP TABLE t */', false).canWrite, false);
});

test('does not nest block comments outside PostgreSQL', () => {
  assert.equal(classifySql('SELECT 1 /* /* */ ; DROP TABLE t; /* */', true).canWrite, true);
  assert.equal(classifySql('SELECT 1 /* /* */ ; DROP TABLE t; /* */', false).canWrite, true);
  assert.equal(classifySql('SELECT 1 /* outer /* inner */ DROP TABLE t */', false, true).canWrite, false);
});

test('marks only SELECT, WITH, and VALUES as SQL-pageable', () => {
  assert.equal(isPageableSql('SELECT 1'), true);
  assert.equal(isPageableSql('WITH x AS (SELECT 1) SELECT * FROM x'), true);
  assert.equal(isPageableSql('VALUES (1)'), true);
  assert.equal(isPageableSql('EXPLAIN SELECT 1'), false);
  assert.equal(isPageableSql('PRAGMA table_info(t)'), false);
});

test('supports PostgreSQL dollar quoting and doubled quotes', () => {
  assert.equal(classifySql("SELECT $$DROP TABLE x;$$").canWrite, false);
  assert.equal(classifySql("SELECT 'it''s fine; DROP TABLE x'").canWrite, false);
  assert.equal(classifySql("SELECT $tag$; DELETE FROM t; $tag$").canWrite, false);
});

test('MySQL backslash escaping cannot hide a later write', () => {
  assert.equal(classifySql("SELECT 'a\\'' AS x; DROP TABLE t", true).canWrite, true);
  assert.equal(classifySql('SELECT $foo$; DROP TABLE t; $foo$', true).canWrite, true);
});

test('MySQL hash and dash operators are not treated as comments in PostgreSQL', () => {
  assert.equal(classifySql("SELECT '{}'::jsonb #> '{}'; DROP TABLE t").canWrite, true);
  assert.equal(classifySql('SELECT 1--2; DROP TABLE t', true).canWrite, true);
  assert.equal(classifySql('SELECT 1 -- comment; DROP TABLE t', true).canWrite, false);
});

test('requires one statement for paginated queries', () => {
  assert.throws(() => queryStatement('SELECT 1; SELECT 2'), /exactly one statement/);
  assert.equal(splitSql('SELECT 1; -- trailing\n').length, 1);
  assert.match(paginateSql('SELECT 1', 2, 200), /LIMIT 200 OFFSET 200/);
  assert.match(paginateSql('SELECT 1', 2, 200, 201), /LIMIT 201 OFFSET 200/);
});

test('Redis read allowlist and denied commands', () => {
  assert.equal(classifyRedis(redisCommand('GET "hello world"')).readOnly, true);
  assert.equal(classifyRedis(redisCommand('KEYS *')).denied, true);
  assert.equal(classifyRedis(redisCommand('EVAL "return 1" 0')).denied, true);
  assert.equal(classifyRedis(redisCommand('SELECT 1')).denied, true);
  assert.equal(classifyRedis(redisCommand('MULTI')).denied, true);
  assert.equal(classifyRedis(redisCommand('SET key value')).writeCommand, true);
  assert.deepEqual(redisCommand('GET ""').args, ['']);
  assert.deepEqual(redisCommand('SET key ""').args, ['key', '']);
  assert.deepEqual(redisCommand('SET key a/*b').args, ['key', 'a/*b']);
  assert.deepEqual(redisCommand('GET "a b"').args, ['a b']);
  assert.throws(() => redisCommand('GET "a'), /Unterminated/);
});

test('classifies adversarial read and write forms', () => {
  const reads = [
    'SELECT 1',
    'SELECT * FROM t',
    "SELECT 'DROP TABLE t' AS x",
    'SELECT 1 /* DELETE */',
    'SELECT 1 -- DROP',
    'WITH x AS (SELECT 1) SELECT * FROM x',
    'VALUES (1), (2)',
    'SHOW TABLES',
    'SHOW CREATE TABLE t',
    'DESCRIBE DELETE',
    'DESC users',
    'EXPLAIN SELECT 1',
    'EXPLAIN (FORMAT JSON) SELECT 1',
    'PRAGMA table_info(users)',
    'PRAGMA main.index_list(users)',
    'PRAGMA foreign_key_list(users)',
    'PRAGMA database_list',
    'PRAGMA compile_options',
    'SELECT "delete" FROM t',
    "SELECT 1 #> '{}'",
    'SELECT 1 -- comment',
    'SELECT $$DROP TABLE x;$$',
    'SELECT $tag$; DELETE FROM t; $tag$',
    'SELECT 1; SELECT 2',
  ];
  const writes = [
    'INSERT INTO t VALUES (1)',
    'UPDATE t SET a=1',
    'DELETE FROM t',
    'REPLACE INTO t VALUES (1)',
    'MERGE INTO t USING s ON 1=1 WHEN MATCHED THEN UPDATE SET a=1',
    'CREATE TABLE t(id int)',
    'ALTER TABLE t ADD c int',
    'DROP TABLE t',
    'TRUNCATE TABLE t',
    "COMMENT ON TABLE t IS 'x'",
    'GRANT SELECT ON t TO u',
    'REVOKE SELECT ON t FROM u',
    'VACUUM',
    'ANALYZE t',
    "ATTACH DATABASE 'x' AS x",
    'DETACH DATABASE x',
    'PRAGMA journal_mode = WAL',
    'PRAGMA optimize',
    'PRAGMA user_version = 1',
    'REINDEX t',
    'CLUSTER t',
    'REFRESH MATERIALIZED VIEW v',
    'IMPORT FOREIGN SCHEMA s FROM SERVER x INTO y',
    "LOAD DATA INFILE 'x' INTO TABLE t",
    'LOCK TABLE t',
    'UNLOCK TABLE t',
    'CALL p()',
    'DO $$ BEGIN INSERT INTO t VALUES (1); END $$',
    'HANDLER t OPEN',
    'KILL 1',
    'FLUSH TABLES',
    'RESET ALL',
    'SHUTDOWN',
    'START TRANSACTION',
    'BEGIN',
    'COMMIT',
    'ROLLBACK',
    'SAVEPOINT s',
    'RELEASE SAVEPOINT s',
    'END',
    'SET x = 1',
    'SET TRANSACTION READ ONLY',
    'COPY t FROM STDIN',
    'DECLARE c CURSOR FOR SELECT 1',
    'FETCH NEXT FROM c',
    'MOVE NEXT FROM c',
    'LISTEN channel',
    'NOTIFY channel',
    'UNLISTEN channel',
    'PREPARE p AS SELECT 1',
    'EXECUTE p',
    'DEALLOCATE p',
    'DISCARD ALL',
    "SECURITY LABEL ON TABLE t IS 'x'",
    'USE db',
    'RENAME TABLE a TO b',
    'WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x',
    'WITH x AS (UPDATE t SET a=1 RETURNING *) SELECT * FROM x',
    'WITH x AS (INSERT INTO t VALUES (1) RETURNING *) SELECT * FROM x',
    'SELECT * INTO new_table FROM t',
    'SELECT * FROM t FOR UPDATE',
    'SELECT * FROM t LOCK IN SHARE MODE',
    'EXPLAIN ANALYZE SELECT 1',
    'EXPLAIN ANALYZE DELETE FROM t',
    'EXPLAIN (ANALYZE) DELETE FROM t',
    'SELECT 1; DROP TABLE t',
    'SELECT 1; INSERT INTO t VALUES (1)',
    'SELECT 1; DELETE FROM t',
    'SELECT 1; UPDATE t SET a=1',
    'SELECT 1; CREATE TABLE t(id int)',
    'SELECT 1; PRAGMA journal_mode=WAL',
    "SELECT 1; ATTACH DATABASE 'x' AS x",
    'SELECT 1; VACUUM',
    'SELECT 1; CALL p()',
    'SELECT 1; DO $$ BEGIN INSERT INTO t VALUES (1); END $$',
    'SELECT 1; COPY t FROM STDIN',
    'SELECT 1; EXPLAIN ANALYZE SELECT 1',
    'SELECT 1; WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x',
    'SELECT insert()',
    'SELECT 1 AS delete',
    'SELECT 1 AS update',
    'SELECT * FROM delete',
    'SELECT 1 AS into',
  ];
  for (const sql of reads) assert.equal(classifySql(sql).canWrite, false, sql);
  for (const sql of writes) assert.equal(classifySql(sql).canWrite, true, sql);
});

test('handles SQL limits, empty input, and unterminated literals', () => {
  assert.equal(classifySql(Array.from({ length: 100 }, () => 'SELECT 1;').join(' ')).canWrite, false);
  assert.throws(() => classifySql(Array.from({ length: 101 }, () => 'SELECT 1;').join(' ')), /At most 100 statements/);
  assert.throws(() => classifySql('   '), /SQL is empty/);
  assert.throws(() => classifySql('-- only a comment'), /SQL is empty/);
  assert.throws(() => classifySql("SELECT 'unterminated"), /Unterminated quoted/);
  assert.throws(() => classifySql('SELECT /* unterminated'), /Unterminated block/);
  assert.throws(() => classifySql('SELECT $tag$unterminated'), /Unterminated dollar/);
});

test('classifies PRAGMA reads and writes by exact read allowlist', () => {
  for (const pragma of ['table_info(users)', 'table_xinfo(users)', 'index_list(users)', 'index_info(users)', 'index_xinfo(users)', 'foreign_key_list(users)', 'database_list', 'compile_options']) {
    assert.equal(classifySql(`PRAGMA ${pragma}`).canWrite, false, pragma);
  }
  for (const pragma of ['journal_mode(WAL)', 'journal_mode = WAL', 'query_only', 'query_only = OFF', 'foreign_keys = ON', 'user_version = 1', 'optimize']) {
    assert.equal(classifySql(`PRAGMA ${pragma}`).canWrite, true, pragma);
  }
});
