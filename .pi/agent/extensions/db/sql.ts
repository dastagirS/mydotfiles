import { DbToolError } from './types.ts';

export type SqlTokenKind = 'whitespace' | 'comment' | 'string' | 'quotedIdentifier' | 'number' | 'word' | 'operator' | 'punctuation';

export interface SqlToken {
  kind: SqlTokenKind;
  text: string;
  start: number;
  end: number;
}

export interface SqlStatement {
  sql: string;
  tokens: SqlToken[];
}

export interface SqlClassification {
  canWrite: boolean;
  transactional: boolean;
  transactionControl: boolean;
  nonTransactional: boolean;
  writeWords: string[];
  firstWord: string;
}

export interface RedisCommand {
  command: string;
  args: string[];
}

const WRITE_WORDS = new Set([
  'ALTER', 'ANALYZE', 'ATTACH', 'CALL', 'CLUSTER', 'COMMENT', 'COPY', 'CREATE', 'DEALLOCATE', 'DECLARE',
  'DELETE', 'DETACH', 'DISCARD', 'DO', 'DROP', 'EXECUTE', 'FETCH', 'FLUSH', 'GRANT', 'HANDLER', 'IMPORT',
  'INSERT', 'INTO', 'KILL', 'LISTEN', 'LOAD', 'LOCK', 'MERGE', 'MOVE', 'NOTIFY', 'PREPARE', 'REFRESH',
  'REINDEX', 'RELEASE', 'RENAME', 'REPLACE', 'RESET', 'RESTART', 'REVOKE', 'ROLLBACK', 'SAVEPOINT',
  'SECURITY', 'SET', 'SHUTDOWN', 'START', 'TRUNCATE', 'UNLISTEN', 'UNLOCK', 'UPDATE', 'UPSERT', 'USE',
  'VACUUM',
]);
const TRANSACTION_WORDS = new Set(['BEGIN', 'COMMIT', 'END', 'ROLLBACK', 'SAVEPOINT', 'RELEASE', 'START', 'XA']);
const NON_TRANSACTIONAL_WORDS = new Set(['ALTER', 'ANALYZE', 'ATTACH', 'CLUSTER', 'COMMENT', 'CREATE', 'DETACH', 'DROP', 'FLUSH', 'GRANT', 'PRAGMA', 'REINDEX', 'REFRESH', 'RELEASE', 'RENAME', 'REVOKE', 'TRUNCATE', 'VACUUM']);
const MYSQL_NON_TRANSACTIONAL_WORDS = new Set(['BINLOG', 'CALL', 'CHANGE', 'CHECK', 'HANDLER', 'INSTALL', 'KILL', 'LOCK', 'OPTIMIZE', 'PURGE', 'REPAIR', 'RESET', 'RESTART', 'SET', 'SHUTDOWN', 'STOP', 'UNINSTALL', 'UNLOCK', 'USE']);
const READ_FIRST_WORDS = new Set(['SELECT', 'WITH', 'SHOW', 'EXPLAIN', 'DESCRIBE', 'DESC', 'VALUES', 'PRAGMA']);
const PAGEABLE_FIRST_WORDS = new Set(['SELECT', 'WITH', 'VALUES']);
const READ_PRAGMAS = new Set(['table_info', 'table_xinfo', 'index_list', 'index_info', 'index_xinfo', 'foreign_key_list', 'database_list', 'compile_options']);
const STATEMENTS_MAX = 100;

function isIdentifierStart(character: string): boolean {
  return /[A-Za-z_]/.test(character) || character.charCodeAt(0) > 127;
}

function isIdentifierPart(character: string): boolean {
  return /[A-Za-z0-9_$]/.test(character) || character.charCodeAt(0) > 127;
}

function readQuoted(input: string, start: number, quote: string, mysql: boolean): number {
  let index = start + 1;
  while (index < input.length) {
    if (mysql && input[index] === '\\') {
      index += 2;
      continue;
    }
    if (input[index] === quote) {
      if (input[index + 1] === quote) {
        index += 2;
        continue;
      }
      return index + 1;
    }
    index += 1;
  }
  throw new DbToolError('sql', 'Unterminated quoted value.');
}

function readDollarQuoted(input: string, start: number): number {
  let index = start + 1;
  if (index >= input.length) return start;
  if (input[index] !== '$') {
    if (!/[A-Za-z_]/.test(input[index])) return start;
    index += 1;
    while (index < input.length && /[A-Za-z0-9_]/.test(input[index])) index += 1;
    if (index >= input.length || input[index] !== '$') return start;
  }
  const tag = input.slice(start, index + 1);
  const closing = input.indexOf(tag, index + 1);
  if (closing < 0) throw new DbToolError('sql', 'Unterminated dollar-quoted string.');
  return closing + tag.length;
}

function pushToken(tokens: SqlToken[], kind: SqlTokenKind, input: string, start: number, end: number): void {
  tokens.push({ kind, text: input.slice(start, end), start, end });
}

export function tokenizeSql(input: string, mysql = false, nestedComments = false): SqlToken[] {
  const tokens: SqlToken[] = [];
  let index = 0;
  while (index < input.length) {
    const character = input[index];
    if (/\s/.test(character)) {
      const start = index;
      while (index < input.length && /\s/.test(input[index])) index += 1;
      pushToken(tokens, 'whitespace', input, start, index);
      continue;
    }
    const dashComment = input.startsWith('--', index) && (!mysql || index + 2 >= input.length || /\s/.test(input[index + 2]));
    if (dashComment || (mysql && character === '#')) {
      const start = index;
      while (index < input.length && input[index] !== '\n') index += 1;
      pushToken(tokens, 'comment', input, start, index);
      continue;
    }
    if (input.startsWith('/*', index)) {
      const start = index;
      if (nestedComments) {
        let depth = 1;
        index += 2;
        while (index < input.length && depth > 0) {
          if (input.startsWith('/*', index)) {
            depth += 1;
            index += 2;
          } else if (input.startsWith('*/', index)) {
            depth -= 1;
            index += 2;
          } else {
            index += 1;
          }
        }
        if (depth !== 0) throw new DbToolError('sql', 'Unterminated block comment.');
      } else {
        const end = input.indexOf('*/', index + 2);
        if (end < 0) throw new DbToolError('sql', 'Unterminated block comment.');
        index = end + 2;
      }
      pushToken(tokens, 'comment', input, start, index);
      continue;
    }
    if (character === "'") {
      const start = index;
      index = readQuoted(input, index, "'", mysql);
      pushToken(tokens, 'string', input, start, index);
      continue;
    }
    if (character === '"') {
      const start = index;
      index = readQuoted(input, index, '"', mysql);
      pushToken(tokens, 'quotedIdentifier', input, start, index);
      continue;
    }
    if (character === '`') {
      const start = index;
      index = readQuoted(input, index, '`', mysql);
      pushToken(tokens, 'quotedIdentifier', input, start, index);
      continue;
    }
    if (character === '$' && !mysql) {
      const end = readDollarQuoted(input, index);
      if (end > index) {
        const start = index;
        index = end;
        pushToken(tokens, 'string', input, start, index);
        continue;
      }
    }
    if (isIdentifierStart(character)) {
      const start = index;
      index += 1;
      while (index < input.length && isIdentifierPart(input[index])) index += 1;
      pushToken(tokens, 'word', input, start, index);
      continue;
    }
    if (/[0-9]/.test(character)) {
      const start = index;
      index += 1;
      while (index < input.length && /[0-9]/.test(input[index])) index += 1;
      if (input[index] === '.') {
        index += 1;
        while (index < input.length && /[0-9]/.test(input[index])) index += 1;
      }
      if (input[index] === 'e' || input[index] === 'E') {
        const exponentStart = index;
        index += 1;
        if (input[index] === '+' || input[index] === '-') index += 1;
        const digitsStart = index;
        while (index < input.length && /[0-9]/.test(input[index])) index += 1;
        if (digitsStart === index) index = exponentStart;
      }
      pushToken(tokens, 'number', input, start, index);
      continue;
    }
    if ('(),.;'.includes(character)) {
      pushToken(tokens, 'punctuation', input, index, index + 1);
      index += 1;
      continue;
    }
    const start = index;
    index += 1;
    pushToken(tokens, 'operator', input, start, index);
  }
  return tokens;
}

function significant(tokens: SqlToken[]): SqlToken[] {
  return tokens.filter(token => token.kind !== 'whitespace' && token.kind !== 'comment');
}

export function splitSql(input: string, mysql = false, nestedComments = false): SqlStatement[] {
  const tokens = tokenizeSql(input, mysql, nestedComments);
  const statements: SqlStatement[] = [];
  let statementStart = 0;
  let statementTokens: SqlToken[] = [];
  const finish = (end: number): void => {
    if (significant(statementTokens).length > 0) {
      statements.push({ sql: input.slice(statementStart, end).trim(), tokens: statementTokens });
      if (statements.length > STATEMENTS_MAX) throw new DbToolError('sql', `At most ${STATEMENTS_MAX} statements are allowed.`);
    }
    statementTokens = [];
  };
  for (const token of tokens) {
    if (token.kind === 'punctuation' && token.text === ';') {
      finish(token.start);
      statementStart = token.end;
    } else {
      statementTokens.push(token);
    }
  }
  finish(input.length);
  return statements;
}

function wordTokens(tokens: SqlToken[]): string[] {
  return tokens.filter(token => token.kind === 'word' && !token.text.startsWith('$')).map(token => token.text.toUpperCase());
}

export function classifySql(input: string, mysql = false, nestedComments = false): SqlClassification {
  const statements = splitSql(input, mysql, nestedComments);
  if (statements.length === 0) throw new DbToolError('sql', 'SQL is empty.');
  const allWords: string[] = [];
  const writeWords = new Set<string>();
  let transactionControl = false;
  let nonTransactional = false;
  for (const statement of statements) {
    if (mysql && statement.tokens.some(token => token.kind === 'comment' && (token.text.startsWith('/*!') || token.text.startsWith('/*M!')))) {
      writeWords.add('MYSQL_EXECUTABLE_COMMENT');
    }
    const words = wordTokens(statement.tokens);
    if (words.length === 0) throw new DbToolError('sql', 'SQL contains no executable statement.');
    allWords.push(...words);
    const firstWord = words[0];
    if (TRANSACTION_WORDS.has(firstWord) || (firstWord === 'SET' && words.includes('TRANSACTION'))) transactionControl = true;
    if (words.some(word => NON_TRANSACTIONAL_WORDS.has(word))) nonTransactional = true;
    if (mysql && words.some(word => MYSQL_NON_TRANSACTIONAL_WORDS.has(word))) nonTransactional = true;
    if (firstWord === 'EXPLAIN') {
      for (const word of words) {
        if (WRITE_WORDS.has(word)) writeWords.add(word);
      }
      continue;
    }
    if (firstWord === 'PRAGMA') {
      const pragmaWords = words.slice(1);
      const hasAssignment = statement.tokens.some(token => token.kind === 'operator' && token.text === '=');
      if (hasAssignment || !pragmaWords.some(word => READ_PRAGMAS.has(word.toLowerCase()))) writeWords.add('PRAGMA');
      continue;
    }
    if (firstWord === 'SHOW' || firstWord === 'DESCRIBE' || firstWord === 'DESC') continue;
    if (!READ_FIRST_WORDS.has(firstWord)) {
      writeWords.add(firstWord);
      continue;
    }
    for (const word of words) {
      if (WRITE_WORDS.has(word)) writeWords.add(word);
    }
  }
  const canWrite = writeWords.size > 0;
  const transactional = canWrite && !transactionControl && !nonTransactional;
  return {
    canWrite,
    transactional,
    transactionControl,
    nonTransactional,
    writeWords: [...writeWords],
    firstWord: allWords[0] ?? '',
  };
}

export function queryStatement(input: string, mysql = false, nestedComments = false): string {
  const statements = splitSql(input, mysql, nestedComments);
  if (statements.length !== 1) throw new DbToolError('sql', 'Queries must contain exactly one statement.');
  const classification = classifySql(input, mysql, nestedComments);
  if (classification.canWrite) throw new DbToolError('permission', `Read-only query rejected write tokens: ${classification.writeWords.join(', ')}.`);
  return statements[0].sql;
}

export function isPageableSql(input: string, mysql = false, nestedComments = false): boolean {
  const firstWord = significant(tokenizeSql(input, mysql, nestedComments)).find(token => token.kind === 'word');
  return firstWord !== undefined && PAGEABLE_FIRST_WORDS.has(firstWord.text.toUpperCase());
}

export function paginateSql(statement: string, page: number, pageSize: number, limit = pageSize): string {
  const offset = (page - 1) * pageSize;
  return `SELECT * FROM (${statement}) AS pi_page LIMIT ${limit} OFFSET ${offset}`;
}

function readRedisArguments(input: string): string[] {
  const words: string[] = [];
  let index = 0;
  while (index < input.length) {
    while (index < input.length && /\s/.test(input[index])) index += 1;
    if (index >= input.length) break;
    let value = '';
    let started = false;
    while (index < input.length && !/\s/.test(input[index])) {
      const character = input[index];
      if (character === '"' || character === "'") {
        const quote = character;
        let terminated = false;
        index += 1;
        while (index < input.length) {
          const inner = input[index];
          if (inner === '\\' && index + 1 < input.length) {
            value += input[index + 1];
            index += 2;
            continue;
          }
          if (inner === quote) {
            index += 1;
            terminated = true;
            break;
          }
          value += inner;
          index += 1;
        }
        if (!terminated) throw new DbToolError('redis', 'Unterminated quoted argument.');
        started = true;
        continue;
      }
      if (character === '\\' && index + 1 < input.length) {
        value += input[index + 1];
        index += 2;
        started = true;
        continue;
      }
      value += character;
      index += 1;
      started = true;
    }
    if (started) words.push(value);
  }
  return words;
}

export function redisCommand(input: string): RedisCommand {
  const words = readRedisArguments(input);
  if (words.length === 0 || !words[0]) throw new DbToolError('redis', 'Redis command is empty.');
  const command = words[0].toUpperCase();
  return { command, args: words.slice(1) };
}

const REDIS_READ_COMMANDS = new Set([
  'BITCOUNT', 'BITPOS', 'DBSIZE', 'DUMP', 'EXISTS', 'EXPIRETIME', 'GEODIST', 'GEOHASH', 'GEOPOS',
  'GEOSEARCH', 'GET', 'GETBIT', 'GETRANGE', 'HEXISTS', 'HGET', 'HGETALL', 'HKEYS', 'HLEN', 'HMGET',
  'HSCAN', 'HSTRLEN', 'HVALS', 'LINDEX', 'LLEN', 'LRANGE', 'MGET', 'PFCOUNT', 'PTTL',
  'SCAN', 'SCARD', 'SDIFF', 'SINTER', 'SISMEMBER', 'SMEMBERS', 'SMISMEMBER', 'SRANDMEMBER', 'SSCAN',
  'STRLEN', 'SUBSTR', 'TIME', 'TTL', 'TYPE', 'XINFO', 'XLEN', 'XRANGE', 'XREVRANGE', 'ZCARD',
  'ZCOUNT', 'ZDIFF', 'ZINTER', 'ZLEXCOUNT', 'ZMSCORE', 'ZRANGE', 'ZRANGEBYLEX', 'ZRANGEBYSCORE',
  'ZRANK', 'ZREVRANGE', 'ZREVRANGEBYLEX', 'ZREVRANGEBYSCORE', 'ZREVRANK', 'ZSCAN', 'ZSCORE',
  'ZUNION',
]);
const REDIS_DENIED_COMMANDS = new Set([
  'ACL', 'ASKING', 'AUTH', 'BGREWRITEAOF', 'BGSAVE', 'CLIENT', 'CLUSTER', 'CONFIG', 'DEBUG', 'DISCARD',
  'EVAL', 'EVALSHA', 'EXEC', 'FAILOVER', 'FCALL', 'FCALL_RO', 'FLUSHALL', 'FLUSHDB', 'FUNCTION', 'HELLO',
  'INFO', 'KEYS', 'LATENCY', 'MEMORY', 'MIGRATE', 'MODULE', 'MONITOR', 'MULTI', 'PSUBSCRIBE', 'PUBLISH',
  'PUNSUBSCRIBE', 'QUIT', 'RANDOMKEY', 'READONLY', 'READWRITE', 'REPLICAOF', 'RESET', 'SAVE', 'SCRIPT',
  'SELECT', 'SHUTDOWN', 'SLAVEOF', 'SLOWLOG', 'SSUBSCRIBE', 'SUBSCRIBE', 'SUNSUBSCRIBE', 'SWAPDB',
  'UNSUBSCRIBE', 'UNWATCH', 'WATCH',
]);

export interface RedisClassification {
  readOnly: boolean;
  denied: boolean;
  writeCommand: boolean;
}

export function classifyRedis(command: RedisCommand): RedisClassification {
  const denied = REDIS_DENIED_COMMANDS.has(command.command);
  const readOnly = REDIS_READ_COMMANDS.has(command.command);
  return { readOnly, denied, writeCommand: !readOnly };
}

export function assertRedisReadOnly(command: RedisCommand): void {
  const classification = classifyRedis(command);
  if (classification.denied) throw new DbToolError('permission', `Redis command ${command.command} is denied.`);
  if (!classification.readOnly) throw new DbToolError('permission', `Read-only Redis query rejected command ${command.command}.`);
}
