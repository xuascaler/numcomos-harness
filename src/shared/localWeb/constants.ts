export const LocalSocket = {
  Path: '/api/agent/stream',
  Protocol: 'lobster-local-v1',
} as const;

export const LocalPage = { ModelSetup: '/?setup=model' } as const;

export const DshView = {
  Page: '/?setup=dsh', Route: '/api/agent/ecosystem', TicketPrefix: '/dsh/open/',
} as const;

export const LocalNotice = { Interrupted: 'web-session-interrupted' } as const;
