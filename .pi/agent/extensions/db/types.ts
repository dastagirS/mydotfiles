export type JsonPrimitive = null | boolean | number | string;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export type DbEngine = 'postgres' | 'mysql' | 'sqlite' | 'redis';
export type ConfigSource = 'global' | 'project';
export type SshAuthType = 'password' | 'privateKey' | 'agent';

export interface TlsConfig {
  caFile?: string;
  certFile?: string;
  keyFile?: string;
  serverName?: string;
}

export interface SshAuth {
  type: SshAuthType;
  password?: string;
  passwordFile?: string;
  privateKey?: string;
  privateKeyPath?: string;
  passphrase?: string;
  passphraseFile?: string;
  agentSocket?: string;
}

export interface SshProfile {
  name: string;
  source: ConfigSource;
  host: string;
  port: number;
  username: string;
  auth: SshAuth;
  hostKey?: string;
  connectTimeoutMs: number;
  keepaliveIntervalMs: number;
}

export interface DbProfile {
  name: string;
  source: ConfigSource;
  engine: DbEngine;
  host?: string;
  port?: number;
  database?: string | number;
  path?: string;
  username?: string;
  password?: string;
  passwordFile?: string;
  readOnly: boolean;
  sshProfile?: string;
  idleTimeoutMinutes: number;
  tls?: TlsConfig;
}

export interface LoadedConfig {
  profiles: Map<string, DbProfile>;
  sshProfiles: Map<string, SshProfile>;
}

export type InspectTarget = 'schemas' | 'tables' | 'columns' | 'indexes' | 'keys';
export type ExportFormat = 'csv' | 'json';

export interface DbQueryResult {
  action: 'query';
  profile: string;
  engine: DbEngine;
  columns: string[];
  rows: JsonObject[];
  page: number;
  pageSize: number;
  rowsReturned: number;
  truncated: boolean;
  bytes: number;
}

export interface DbStatementResult {
  index: number;
  rowsAffected: number | null;
}

export interface DbExecuteResult {
  action: 'execute';
  profile: string;
  engine: DbEngine;
  statements: DbStatementResult[];
  rowsAffected: number;
  rolledBack: boolean;
  transaction: 'committed' | 'rolled-back' | 'none';
}

export interface DbExportResult {
  action: 'export';
  profile: string;
  engine: DbEngine;
  path: string;
  format: ExportFormat;
  page: number;
  pageSize: number;
  rowsReturned: number;
  truncated: boolean;
  bytes: number;
}

export interface DbInspectResult {
  action: 'inspect';
  profile: string;
  engine: DbEngine;
  target: InspectTarget;
  items: JsonObject[];
  shown: number;
  truncated: boolean;
  cursor?: string;
}

export type DbResult = DbQueryResult | DbExecuteResult | DbExportResult | DbInspectResult;

export interface RawQueryResult {
  columns: string[];
  rows: JsonObject[];
  rowsAffected: number | null;
  truncated?: boolean;
}

export interface InspectionPage {
  items: JsonObject[];
  truncated: boolean;
  cursor?: string;
}

export interface DbSession {
  engine: DbEngine;
  queryPage(sql: string, page: number, signal: AbortSignal): Promise<RawQueryResult>;
  execute(sql: string, signal: AbortSignal): Promise<{ statements: DbStatementResult[]; rolledBack: boolean; transaction: DbExecuteResult['transaction'] }>;
  inspect(target: InspectTarget, schema: string | undefined, table: string | undefined, pattern: string | undefined, cursor: string | undefined, signal: AbortSignal): Promise<InspectionPage>;
  exportRows(sql: string, page: number, signal: AbortSignal): Promise<{ columns: string[]; rows: JsonObject[]; rowsAffected: number | null; truncated: boolean }>;
  close(): Promise<void>;
}

export interface SshTunnel {
  readonly port: number;
  readonly closed: boolean;
  close(): Promise<void>;
}

export interface ConnectionView {
  profile: string;
  engine: DbEngine;
  source: ConfigSource;
  host: string;
  readOnly: boolean;
  connected: boolean;
  sshProfile?: string;
  busy: number;
  lastUsedAt: number | null;
}

export class DbToolError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'DbToolError';
    this.code = code;
  }
}
