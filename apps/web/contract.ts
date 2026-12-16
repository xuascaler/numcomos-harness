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
export const ServiceRole = { control: 'control', scheduler: 'scheduler' } as const;
export type ServiceRole = typeof ServiceRole[keyof typeof ServiceRole];
export type ServiceHealth = {
  controls: number; schedulers: number; schedulerSeen: string | null;
  requests: number; changes: number; pending: number;
};
export type Fleet = {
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
export type FileEntry = { name: string; directory: boolean; size: number };
export const Office = { word: 'docx', sheet: 'xlsx', slides: 'pptx' } as const;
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
  office: '/api/office', officePreview: '/api/office/preview', officeApply: '/api/office/apply',
  folder: '/api/folder', transfer: '/api/transfer',
  ops: '/api/admin/operations', restart: '/internal/restart', signIn: '/api/auth/token',
  users: '/api/admin/users', skills: '/api/skills', auth: '/api/auth/status',
  login: '/api/auth/login', callback: '/api/auth/callback', logout: '/api/auth/logout',
  control: '/internal/runtime', identity: '/api/identity',
  runs: '/api/runs',
  files: '/api/files', tasks: '/api/tasks', agent: '/api/agent',
  sessions: '/api/sessions', chat: '/api/chat', models: '/v1/models',
  completions: '/v1/chat/completions', live: '/livez', ready: '/readyz',
} as const;
export const State = {
  waiting: 'waiting', running: 'running', failed: 'failed', done: 'done',
  review: 'review', cancelled: 'cancelled', cancelling: 'cancelling', archived: 'archived',
} as const;
export const Failure = {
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
  cursor: number; id: string; taskId: string | null; session: string; prompt: string;
  scheduledAt: number | null; started: number; finished: number | null; status: Task['status'];
  failure: Failure | null; deleted: number; snapshot: string; requestId: string; native: string | null;
};
export type RunEvent = { seq: number; at: number; kind: string; text: string };
export const isActive = (status: Task['status']) => status === State.running || status === State.cancelling;
export type Task = {
  readOnly: number; delivery: Delivery | null; denied: number; timeouts: number; expectedFile: string | null;
  id: string; schedule: string; zone: string; prompt: string; due: number;
  status: typeof State[keyof typeof State]; result: string | null };
export const Role = { user: 'user', assistant: 'assistant' } as const;
export type Message = { role: typeof Role[keyof typeof Role]; content: string };
export type SessionPage = { messages: Message[]; next: number | null; skipped: number };
export type Submission = { id: string; session: string; status: Run['status']; prompt: string; history: SessionPage };
export type Session = { id: string; title: string; branch?: number };
export type Frame = { guidance: Guidance } | { specialist: string } | { text: string } | { id: string } | { error: true };
