import type { Theme } from '@earendil-works/pi-coding-agent';
import { wrapTextWithAnsi } from '@earendil-works/pi-tui';
import { tokenizeSql, type SqlToken } from './sql.ts';
import type { DbEngine } from './types.ts';

const SQL_KEYWORDS = new Set([
  'ALL', 'ALTER', 'AND', 'ANY', 'AS', 'ASC', 'BEGIN', 'BETWEEN', 'BY', 'CASE', 'CAST', 'CHECK', 'COLUMN',
  'COMMIT', 'CONSTRAINT', 'CREATE', 'CROSS', 'CURRENT', 'DATABASE', 'DEFAULT', 'DELETE', 'DESC', 'DISTINCT',
  'DROP', 'ELSE', 'END', 'EXISTS', 'EXPLAIN', 'FALSE', 'FETCH', 'FOR', 'FOREIGN', 'FROM', 'FULL', 'GRANT',
  'GROUP', 'HAVING', 'IN', 'INDEX', 'INNER', 'INSERT', 'INTERSECT', 'INTO', 'IS', 'JOIN', 'KEY', 'LEFT',
  'LIKE', 'LIMIT', 'NOT', 'NULL', 'OFFSET', 'ON', 'OR', 'ORDER', 'OUTER', 'PRIMARY', 'REFERENCES', 'RETURNING',
  'REVOKE', 'RIGHT', 'ROLLBACK', 'SELECT', 'SET', 'SHOW', 'TABLE', 'THEN', 'TRANSACTION', 'TRUE', 'UNION',
  'UNIQUE', 'UPDATE', 'USING', 'VALUES', 'VIEW', 'WHEN', 'WHERE', 'WITH',
]);

function colorToken(token: SqlToken, theme: Theme): string {
  if (token.kind === 'comment') return theme.fg('syntaxComment', token.text);
  if (token.kind === 'string') return theme.fg('syntaxString', token.text);
  if (token.kind === 'quotedIdentifier') return theme.fg('syntaxType', token.text);
  if (token.kind === 'number') return theme.fg('syntaxNumber', token.text);
  if (token.kind === 'word') {
    return SQL_KEYWORDS.has(token.text.toUpperCase()) ? theme.fg('syntaxKeyword', token.text) : theme.fg('syntaxVariable', token.text);
  }
  if (token.kind === 'operator') return theme.fg('syntaxOperator', token.text);
  if (token.kind === 'punctuation') return theme.fg('syntaxPunctuation', token.text);
  return token.text;
}

function splitColored(text: string, color: (part: string) => string): string[] {
  return text.split('\n').map(part => color(part));
}

export function highlightSqlLines(sql: string, width: number, theme: Theme, engine: DbEngine): string[] {
  let tokens: SqlToken[];
  try {
    tokens = tokenizeSql(sql, engine === 'mysql', engine === 'postgres');
  } catch {
    return wrapTextWithAnsi(sql, Math.max(1, width));
  }
  const lines: string[] = [''];
  for (const token of tokens) {
    const colored = splitColored(token.text, part => colorToken({ ...token, text: part }, theme));
    for (let index = 0; index < colored.length; index += 1) {
      lines[lines.length - 1] += colored[index];
      if (index < colored.length - 1) lines.push('');
    }
  }
  return lines.flatMap(line => wrapTextWithAnsi(line, Math.max(1, width)));
}

export function highlightRedisLines(command: string, width: number, theme: Theme): string[] {
  let tokens: SqlToken[];
  try {
    tokens = tokenizeSql(command);
  } catch {
    return wrapTextWithAnsi(command, Math.max(1, width));
  }
  let firstWord = true;
  const lines: string[] = [''];
  for (const token of tokens) {
    let colored: string;
    if (token.kind === 'word') {
      colored = firstWord ? theme.fg('syntaxKeyword', token.text) : theme.fg('syntaxVariable', token.text);
      firstWord = false;
    } else if (token.kind === 'string' || token.kind === 'quotedIdentifier') {
      colored = theme.fg('syntaxString', token.text);
    } else if (token.kind === 'comment') {
      colored = theme.fg('syntaxComment', token.text);
    } else {
      colored = token.text;
    }
    const pieces = splitColored(token.text, () => colored);
    for (let index = 0; index < pieces.length; index += 1) {
      lines[lines.length - 1] += pieces[index];
      if (index < pieces.length - 1) lines.push('');
    }
  }
  return lines.flatMap(line => wrapTextWithAnsi(line, Math.max(1, width)));
}
