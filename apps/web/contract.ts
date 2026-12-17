export const Catalog = { save: 'saveProvider', remove: 'deleteProvider', discover: 'discoverModels', test: 'testProvider' } as const;
export type ModelProvider = { id: string; name: string; endpoint: string; models: string[]; revision: number };
export const Ops = {
  intent: 'configIntent', confirmApplied: 'confirmApplied', confirmNotApplied: 'confirmNotApplied', rejected: 'configRejected',
  assign: 'assign',
  quota: 'quota', provider: 'provider', resetProvider: 'resetProvider',
  pause: 'pause', resume: 'resume', sleep: 'sleep', wake: 'wake', restart: 'restart', model: 'model',
  sso: 'sso', login: 'login', logout: 'logout',
} as const;
export const ModelRole = { main: 'main', specialist: 'specialist', gateway: 'gateway' } as const;
export type ModelRole = typeof ModelRole[keyof typeof ModelRole];
export const Delivery = {
  unconfigured: 'unconfigured', pending: 'pending', delivered: 'delivered', missing: 'missing', review: 'review',
} as const;
export type Delivery = typeof Delivery[keyof typeof Delivery];
export type DeliverySummary = { delivery: Delivery; denied: number; timeouts: number };
export type Metrics = {
  history?: { at: number; archiveDays: number; usageDays: number; summaries: number; snapshots: number; blobs: number; archived: number; original: number; stored: number };
  workspace?: { used: number; limit: number };
  queue?: { limit: number; active: number; queued: number };
  providers?: { provider: string; admitted: number; cancelled: number; wait: number; input: number; output: number }[];
  delivered?: number; missing?: number; denied?: number; timeouts?: number;
  model: string; models: string[]; mcp: number; tasks: number; running: number; review: number;
  done: number; failed: number; cancelled: number; memory: number | null; memoryLimit: number | null;
  storage: number | null; capacity: number | null; cpu: number | null; cpuLimit: number | null;
  usage: { model: string; input: number; output: number; calls: number; usd?: number }[];
  recent: (Partial<DeliverySummary> & { id: string; status: string; started: number; scheduled: number; failure: string | null })[];
  tools: { name: string; at: number }[];
};
export const ChangeState = { applying: 'applying', review: 'review', applied: 'applied', notApplied: 'notApplied' } as const;
export type ChangeState = typeof ChangeState[keyof typeof ChangeState];
export type ConfigIntent = {
  operationId: string; action: typeof Ops.assign | typeof Ops.quota | typeof Ops.provider | typeof Ops.resetProvider;
  state: ChangeState; endpoint: string | null; provider: string | null; revision: number | null;
  cpu: number | null; memory: number | null;
};
export const Scope = { enterprise: 'enterprise', team: 'team', user: 'user', provider: 'provider' } as const;
export type Scope = typeof Scope[keyof typeof Scope];
export const BudgetField = {
  parallel: 'parallel', dayTokens: 'dayTokens', monthTokens: 'monthTokens', dayUsd: 'dayUsd', monthUsd: 'monthUsd',
} as const;
export type BudgetField = typeof BudgetField[keyof typeof BudgetField];
export type BudgetRule = { scope: Scope; name: string; members?: string[] } & Partial<Record<BudgetField, number>>;
export type Bill = { day: string; owner: string; team: string; provider: string; model: string;
  input: number; output: number; usd: number; calls: number; estimated: number; failures: number; unpriced: number };
export type Resources = { revision: number; rules: BudgetRule[]; bills: Bill[]; today: string;
  active: Pick<Bill, 'owner' | 'team' | 'provider'>[] };
export function matchesRule(rule: BudgetRule, item: Pick<Bill, 'owner' | 'team' | 'provider'>) {
  switch (rule.scope) {
    case Scope.enterprise: return true;
    case Scope.team: return item.team === rule.name;
    case Scope.user: return item.owner === rule.name;
    case Scope.provider: return item.provider === rule.name;
  }
}
export const ServiceRole = { control: 'control', scheduler: 'scheduler' } as const;
export type ServiceRole = typeof ServiceRole[keyof typeof ServiceRole];
export type ServiceHealth = {
  controls: number; schedulers: number; schedulerSeen: string | null;
  requests: number; changes: number; pending: number;
};
export const Pressure = {
  overdue: 'overdue', lag: 'lag', queued: 'queuedStarts', models: 'modelQueue',
} as const;
export const Severity = { warning: 'warning', critical: 'critical' } as const;
export type Severity = typeof Severity[keyof typeof Severity];
export type MonitorAlert = {
  id: string; severity: Severity; value: number; threshold: number;
  field: typeof Pressure[keyof typeof Pressure] | Exclude<typeof BudgetField[keyof typeof BudgetField], 'parallel'>;
  scope?: Scope; name?: string; period?: string; limit?: number;
};
export type MonitorSummary = {
  at: number; enabled: boolean; alerts: MonitorAlert[]; pending: number;
  limits: Record<typeof Pressure[keyof typeof Pressure] | 'budgetPercent', number>;
};
export type Fleet = {
  monitor?: MonitorSummary;
  dispatch?: { polling: number; queued: number; starting: number; warm: number; faults: number; overdue: number; lag: number };
  services?: ServiceHealth;
  providers: ModelProvider[]; vault: boolean;
  scalable: boolean; configurable: boolean; endpoints: string[]; webhook: boolean;
  runtimes: { polls?: string; sleeping_polls?: string; change?: ConfigIntent | null; waking?: boolean; provider_id: string | null; provider_revision: number | null; owner: string; enabled: boolean; label: string | null; online: boolean; sleeping: boolean;
    paused: boolean; checked: string; next_due: string | null; selected: string | null; endpoint: string | null; cpu_limit: number | null; memory_limit: number | null; metrics: Metrics | null }[];
  audit: { actor: string; action: string; target: string; at: string }[];
};
export const Management = {
  save: 'save', rotate: 'rotate', revoke: 'revoke', publish: 'publish',
  install: 'install', remove: 'remove', retire: 'retire',
} as const;
export type Account = { owner: string; label: string | null; enabled: boolean; admin: boolean;
  subject: string | null; issuer: string | null; seen: string | null; token: boolean };
export type Skill = { slug: string; version: string; content: string; publisher: string;
  digest: string; installed: boolean; retired: boolean };
export const transferLimit = 8 * 1024 * 1024;
export type FileEntry = { name: string; directory: boolean; size: number; modifiedAt?: number; path?: string };
export const Office = { word: 'docx', sheet: 'xlsx', slides: 'pptx' } as const;
export const EditorAction = {
  open: 'open', read: 'read', create: 'create', save: 'save', checkpoint: 'checkpoint', discard: 'discard',
} as const;
export type Office = typeof Office[keyof typeof Office];
export const officeKind = (path: string) => Object.values(Office).find(ext => path.toLowerCase().endsWith('.' + ext));
export type OfficeTarget = { page: number } & ({ cell: string } | { paragraph: number; run: number });
export type OfficeEvidence = { name: string; revision: string; target: OfficeTarget; digest: string };
export type OfficePreview = { id: string; evidence: OfficeEvidence; original: string; replacement: string };
export const GuidanceState = {
  received: 'received', delivered: 'delivered', undelivered: 'undelivered', uncertain: 'uncertain',
} as const;
export type GuidanceState = typeof GuidanceState[keyof typeof GuidanceState];
export type Guidance = { id: string; text: string; status: GuidanceState };
export const guidanceLimit = 2000;
export const Extension = { mcp: 'mcp', skill: 'skill' } as const;
export const ExtensionAction = { install: 'install', remove: 'remove', disable: 'disable', enable: 'enable' } as const;
export type ExtensionItem = {
  kind: typeof Extension[keyof typeof Extension]; name: string; version: string; description: string;
  installed: boolean; enabled: boolean; revision: string; outdated?: boolean; fixed?: boolean;
  tools?: string[]; transport?: string; content?: string;
};
export const Specialist = { analyst: 'analyst', planner: 'planner', reviewer: 'reviewer' } as const;
export type Specialist = typeof Specialist[keyof typeof Specialist];
export const Decision = { allow: 'allow', deny: 'deny', timeout: 'timeout', cancelled: 'cancelled', pending: 'pending' } as const;
export type Decision = typeof Decision[keyof typeof Decision];
export type Approval = { id: string; runId: string; session: string; scheduled: boolean; prompt: string;
  tool: string; args: unknown; expires: number };
export const Observe = { request: 'x-lobster-observe', enabled: '1', sample: 'x-lobster-sampled-at' } as const;
export const Route = {
  submissions: '/api/submissions', approvals: '/api/approvals', fork: '/api/sessions/fork',
  uiPlugins: '/api/ui-plugins', pluginHealth: '/api/ui-plugins/health',
  extensions: '/api/extensions', skillPreview: '/api/extensions/preview',
  office: '/api/office', officePreview: '/api/office/preview', officeApply: '/api/office/apply', editor: '/api/office/editor',
  folder: '/api/folder', transfer: '/api/transfer', rename: '/api/files/rename',
  metrics: '/metrics', resources: '/api/admin/resources', reservation: '/internal/model/reserve', settlement: '/internal/model/settle',
  ops: '/api/admin/operations', restart: '/internal/restart', signIn: '/api/auth/token',
  users: '/api/admin/users', skills: '/api/skills', auth: '/api/auth/status',
  login: '/api/auth/login', callback: '/api/auth/callback', logout: '/api/auth/logout',
  control: '/internal/runtime', identity: '/api/identity',
  runs: '/api/runs',
  files: '/api/files', tasks: '/api/tasks', taskHistory: '/api/task-history', agent: '/api/agent',
  sessions: '/api/sessions', chat: '/api/chat', models: '/v1/models',
  completions: '/v1/chat/completions', live: '/livez', ready: '/readyz',
} as const;
export const State = {
  waiting: 'waiting', running: 'running', failed: 'failed', done: 'done',
  review: 'review', cancelled: 'cancelled', cancelling: 'cancelling', archived: 'archived',
} as const;
export const Phase = { queue: 'queued', team: 'consulting', model: 'inferring', tool: 'usingTool', approval: 'approving', save: 'committing' } as const;
export type Phase = typeof Phase[keyof typeof Phase];
export type RunLimits = { tokens?: number; seconds?: number; usd?: number; priority?: number };
export const Failure = {
  budget: 'budget',
  restart: 'restart', timeout: 'timeout', execution: 'execution', storage: 'storage',
  uncertain: 'uncertain', cancellation: 'cancellation', legacy: 'legacy',
} as const;
export type Failure = typeof Failure[keyof typeof Failure];
export const Progress = {
  guidance: 'guidance', sending: 'sending', applied: 'applied',
  delivery: 'delivery', specialist: 'specialist', approval: 'approval',
  dispatch: 'dispatch', accepted: 'accepted', text: 'text', artifact: 'artifact', tool: 'tool',
} as const;
export const Action = { guidance: 'guidance', cancel: 'cancel', acknowledge: 'acknowledge', events: 'events' } as const;
export type Run = DeliverySummary & {
  meteredTokens?: number; meteredUsd?: number | null;
  phase?: Phase; cursor: number; id: string; taskId: string | null; session: string; prompt: string;
  scheduledAt: number | null; started: number; finished: number | null; status: Task['status'];
  failure: Failure | null; deleted: number; snapshot: string; requestId: string; native: string | null;
};
export type RunEvent = { seq: number; at: number; kind: string; text: string };
export const isActive = (status: Task['status']) => status === State.running || status === State.cancelling;
export const onceSchedule = '@once';
export type Task = {
  name?: string; enabled?: number; created?: number; updated?: number;
  latest?: string; started?: number; finished?: number;
  limits?: string; readOnly: number; delivery: Delivery | null; denied: number; timeouts: number; expectedFile: string | null;
  id: string; schedule: string; zone: string; prompt: string; due: number;
  status: typeof State[keyof typeof State]; result: string | null };
export const Role = { user: 'user', assistant: 'assistant' } as const;
export type Message = { role: typeof Role[keyof typeof Role]; content: string };
export type SessionPage = { messages: Message[]; next: number | null; skipped: number };
export type Submission = { id: string; session: string; status: Run['status']; prompt: string; history: SessionPage };
export type Session = { id: string; title: string; branch?: number };
export type Frame = { guidance: Guidance } | { specialist: string } | { text: string } | { id: string } | { error: true };
