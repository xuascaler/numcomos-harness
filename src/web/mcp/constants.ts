export const McpRoute = {
  Marketplace: '/api/agent/mcp/marketplace',
  OAuthBegin: '/api/agent/mcp/oauth-begin',
  OAuthFinish: '/api/agent/mcp/oauth-finish',
  OAuthStatus: '/api/agent/mcp/oauth-status',
  OAuthLogout: '/api/agent/mcp/oauth-logout',
  OAuthCancel: '/api/agent/mcp/oauth-cancel',
  List: '/api/agent/mcp/list',
  Create: '/api/agent/mcp/create',
  Update: '/api/agent/mcp/update',
  Delete: '/api/agent/mcp/delete',
  Enabled: '/api/agent/mcp/enabled',
  Discover: '/api/agent/mcp/discover',
} as const;

export const McpError = {
  Confirmation: 'mcp-confirmation',
  Invalid: 'invalid-mcp',
  Failed: 'mcp-failed',
  Credentials: 'mcp-credentials',
  Locked: 'mcp-locked',
  Changed: 'mcp-changed',
  Unsupported: 'mcp-unsupported',
} as const;
export const WebMcpTransport = { Http: 'http', Sse: 'sse', Stdio: 'stdio' } as const;
export type WebMcpTransport = typeof WebMcpTransport[keyof typeof WebMcpTransport];
export const MCP_HTTP = WebMcpTransport.Http;
export const MCP_MASK = '••••••••';
export const MCP_PREFIX = 'web_mcp_';

// Include the actual arguments in the confirmation UI; never put environment
// values in a popup or copy them from one command to another.
export function launchSummary(input: { command?: string; args?: string[]; env?: Record<string, string> }) {
  return JSON.stringify([input.command, ...(input.args ?? [])]) + '\n' + JSON.stringify(Object.keys(input.env ?? {}));
}
