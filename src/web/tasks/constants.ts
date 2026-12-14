export const ALL_TASKS_HEADER = 'X-Lobster-All-Tasks';
export const TaskRoute = {
  List: '/api/tasks/list',
  Create: '/api/tasks/create',
  Delete: '/api/tasks/delete',
  Enabled: '/api/tasks/enabled',
  Update: '/api/tasks/update',
  Run: '/api/tasks/run',
  Stop: '/api/tasks/stop',
  Runs: '/api/tasks/runs',
  Session: '/api/tasks/session',
  ResendWeixinReport: '/api/tasks/resend-weixin-report',
} as const;

export const TaskSchedule = { Once: 'once', Daily: 'daily', Weekly: 'weekly' } as const;
export type TaskSchedule = typeof TaskSchedule[keyof typeof TaskSchedule];

export const TaskError = {
  Failed: 'task-failed',
  Interrupted: 'task-interrupted',
  Missed: 'task-missed',
  Directory: 'task-directory-unavailable',
  Webhook: 'task-webhook-invalid',
  Channel: 'task-channel-invalid',
  Timeout: 'task-timeout-invalid',
} as const;

export interface TaskInput {
  title: string;
  prompt: string;
  schedule: TaskSchedule;
  /** Local clock time, HH:mm. */
  time: string;
  /** Local date for one-off tasks, YYYY-MM-DD. */
  date?: string;
  /** Sunday = 0. */
  weekday?: number;
}

export interface Task extends TaskInput {
  id: string;
  enabled: boolean;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastSessionId: string | null;
  lastError: string | null;
  running: boolean;
}
