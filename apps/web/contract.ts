export const Ops = {
  quota: 'quota', provider: 'provider', resetProvider: 'resetProvider',
  pause: 'pause', resume: 'resume', sleep: 'sleep', wake: 'wake', restart: 'restart', model: 'model',
  sso: 'sso', login: 'login', logout: 'logout',
} as const;
export type Metrics = {
  model: string; models: string[]; mcp: number; tasks: number; running: number; review: number;
  done: number; failed: number; cancelled: number; memory: number | null; memoryLimit: number | null;
  storage: number | null; capacity: number | null; cpu: number | null; cpuLimit: number | null;
  usage: { model: string; input: number; output: number; calls: number; usd?: number }[];
  recent: { id: string; status: string; started: number; scheduled: number; failure: string | null }[];
  tools: { name: string; at: number }[];
};
export type Fleet = {
  scalable: boolean; configurable: boolean; endpoints: string[]; webhook: boolean;
  runtimes: { owner: string; enabled: boolean; label: string | null; online: boolean; sleeping: boolean;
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
export const Route = {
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
  dispatch: 'dispatch', accepted: 'accepted', text: 'text', artifact: 'artifact', tool: 'tool',
} as const;
export const Action = { cancel: 'cancel', acknowledge: 'acknowledge', events: 'events' } as const;
export type Run = {
  cursor: number; id: string; taskId: string | null; session: string; prompt: string;
  scheduledAt: number | null; started: number; finished: number | null; status: Task['status'];
  failure: Failure | null; deleted: number; snapshot: string; requestId: string; native: string | null;
};
export type RunEvent = { seq: number; at: number; kind: string; text: string };
export const isActive = (status: Task['status']) => status === State.running || status === State.cancelling;
export type Task = { id: string; schedule: string; zone: string; prompt: string; due: number;
  status: typeof State[keyof typeof State]; result: string | null };
export const Role = { user: 'user', assistant: 'assistant' } as const;
export type Message = { role: typeof Role[keyof typeof Role]; content: string };
export type Session = { id: string; title: string };
export type Frame = { text: string } | { id: string } | { error: true };
