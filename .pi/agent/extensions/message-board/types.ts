export type AgentState = 'working' | 'blocked' | 'ready' | 'idle' | 'error' | 'stopped' | 'interrupted';
export type ReportKind = 'progress' | 'needs_decision' | 'result' | 'failed';
export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type JobState = 'starting' | 'working' | 'idle' | 'error' | 'cancelling' | 'cancelled' | 'exited' | 'interrupted';
export type JobStage = 'assigned' | 'needs_decision' | 'result_reported' | 'failed' | 'startup_failed';

export interface AgentIndicator {
  ordinal: number;
  state: AgentState;
}

export interface Availability {
  pending: number;
  stalled?: boolean;
  agents?: AgentIndicator[];
}

export interface Assignment {
  task: string;
  scope: string[];
  acceptance: string[];
  cwd: string;
  provider?: string;
  model?: string;
  thinking?: ThinkingLevel;
}

export interface AssignmentInput {
  task?: unknown;
  scope?: unknown;
  acceptance?: unknown;
  cwd?: unknown;
  provider?: unknown;
  model?: unknown;
  thinking?: unknown;
}

export interface Job {
  id: string;
  definition: Assignment;
  revision: number;
  state: JobState;
  stage: JobStage;
}

export interface Report {
  kind: string;
  summary: string;
  details?: string;
  artifacts?: string[];
}

export interface ReportInput {
  kind?: unknown;
  summary?: unknown;
  details?: unknown;
  artifacts?: unknown;
}

export interface BoardConfig {
  parentId: string;
  cwd: string;
  agentDir: string;
  packageRoot: string;
  token: string;
  umask: number;
}

export interface WorkerConfiguration extends BoardConfig {
  jobId: string;
  extensionPath: string;
  url: string;
  provider?: string;
  model?: string;
  thinking?: ThinkingLevel;
  sessionDir: string;
}

export interface BoardConnection {
  url: string;
  token: string;
  consumer?: string;
  path?: string;
  configuration?: BoardConfig;
}

export interface BoardEndpoint {
  pid: number;
  url: string;
}

export interface EventRecord {
  sequence: number;
  id: string;
  job_id: string;
  revision: number;
  source: string;
  kind: string;
  summary: string;
  payload: unknown;
  created_ms: number;
  consumer: string | null;
  handled: number;
  attempts: number;
  answer: string | null;
}

export interface ClaimedEvent extends EventRecord {
  answerTruncated: boolean;
}

export interface BoardJobStatus {
  id: string;
  revision: number;
  state: JobState;
  stage: JobStage;
  cwdPreview: string;
  taskPreview: string;
}

export interface UnresolvedReport {
  id: string;
  job_id: string;
  summary: string;
  handled: number;
  summaryTruncated: boolean;
}

export interface BoardStatus extends Availability {
  jobs: BoardJobStatus[];
  unresolved: UnresolvedReport[];
}

export interface BoardStatusResult extends BoardStatus {
  parentId: string;
  cwd: string;
}

export interface CommandBody {
  action: string;
  kind?: unknown;
  summary?: unknown;
  details?: unknown;
  artifacts?: unknown;
  revision?: unknown;
  eventId?: unknown;
  consumer?: unknown;
  ids?: unknown;
  commandId?: unknown;
  jobId?: unknown;
  answer?: unknown;
  task?: unknown;
  scope?: unknown;
  acceptance?: unknown;
  cwd?: unknown;
  provider?: unknown;
  model?: unknown;
  thinking?: unknown;
  taskKey?: unknown;
  to?: unknown;
  parentId?: unknown;
}

export interface CommandResult {
  accepted?: boolean;
  duplicate?: boolean;
  jobId?: string;
  revision?: number;
  cwd?: string;
  eventId?: string;
  alreadyAnswered?: string;
  cancellationRequested?: string;
  acknowledged?: string[];
  retryEnabled?: boolean;
  stopping?: boolean;
  reconnected?: boolean;
  job?: Job | undefined;
  events?: ClaimedEvent[];
  delivery?: string;
  parentId?: string;
  jobs?: BoardJobStatus[];
  unresolved?: UnresolvedReport[];
  pending?: number;
  stalled?: boolean;
  agents?: AgentIndicator[];
  deliveryMode?: string;
}

export interface WorkerCredentials {
  url: string;
  token: string;
}

export interface RpcPromptCommand {
  type: 'prompt';
  message: string;
  streamingBehavior?: 'steer';
}

export interface RpcUiResponseCommand {
  type: 'extension_ui_response';
  id: string;
  confirmed?: boolean;
  value?: string;
}

export type RpcCommand = RpcPromptCommand | RpcUiResponseCommand;

export interface RpcUiRequest {
  id: string;
  method: string;
  title?: unknown;
  options?: string[];
}

export type RpcRecord =
  | { type: 'response'; id: string; success?: boolean; command?: string; startupPhase?: string; errorType?: string }
  | { type: 'agent_start' }
  | { type: 'agent_settled' }
  | { type: 'extension_ui_request'; id: string; method: string; title?: unknown; options?: string[] };
