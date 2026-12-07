import type { JsonObject, JsonValue } from './types.ts';
import { DbToolError } from './types.ts';

const SERIALIZE_DEPTH_MAX = 20;
const RESULT_BYTES_MAX = 256 * 1024;
const UNPAGED_ROWS_MAX = 10000;

export function toJsonValue(value: unknown, depth = 0): JsonValue {
  if (depth > SERIALIZE_DEPTH_MAX) return '[depth limit]';
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return Buffer.from(value).toString('base64');
  if (Array.isArray(value)) return value.map(item => toJsonValue(item, depth + 1));
  if (typeof value === 'object') {
    const object: { [key: string]: JsonValue } = {};
    for (const [key, item] of Object.entries(value)) object[key] = toJsonValue(item, depth + 1);
    return object;
  }
  return String(value);
}

export function toJsonObject(value: unknown): JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { value: toJsonValue(value) };
  const object: JsonObject = {};
  for (const [key, item] of Object.entries(value)) object[key] = toJsonValue(item);
  return object;
}

export function resultBytes(columns: string[], rows: JsonObject[]): number {
  return Buffer.byteLength(JSON.stringify({ columns, rows }), 'utf8');
}

export function assertUnpagedRows(count: number): void {
  if (count > UNPAGED_ROWS_MAX) {
    throw new DbToolError('query', `Unpaginated result contains more than ${UNPAGED_ROWS_MAX} rows; use a pageable SELECT, WITH, or VALUES statement.`);
  }
}

export function slicePage<T>(rows: T[], page: number, pageSize: number): { rows: T[]; truncated: boolean } {
  const start = (page - 1) * pageSize;
  const window = rows.slice(start, start + pageSize + 1);
  return { rows: window.slice(0, pageSize), truncated: window.length > pageSize };
}

export function capRows(columns: string[], rows: JsonObject[], pageSize: number): { rows: JsonObject[]; truncated: boolean; bytes: number } {
  const required = Math.min(pageSize, rows.length);
  const kept = rows.slice(0, required);
  let truncated = rows.length > required;
  while (kept.length > 0 && resultBytes(columns, kept) > RESULT_BYTES_MAX) {
    kept.pop();
    truncated = true;
  }
  return { rows: kept, truncated, bytes: resultBytes(columns, kept) };
}

export function quoteCsv(value: JsonValue): string {
  if (value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (!/[",\r\n]/.test(text)) return text;
  return `"${text.replace(/"/g, '""')}"`;
}

export function csvLine(columns: string[], row: JsonObject): string {
  return `${columns.map(column => quoteCsv(row[column] ?? null)).join(',')}\r\n`;
}
