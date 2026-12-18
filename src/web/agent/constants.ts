import type { ApprovalState } from '../../shared/cowork/approval';
import type { CoworkSessionSource, CoworkSessionStatus } from '../../shared/cowork/constants';
import type { CoworkGoal } from '../../shared/cowork/goal';
import type { CoworkModelChange } from '../../shared/cowork/modelChange';
import type { DshDeliveryOutcome } from '../../shared/dshEngine/hostConstants';
import { ManagedWeb } from '../../shared/localWeb/managed';
import type { Platform } from '../../shared/platform';

export const AgentRoute = {
  Sessions: '/api/agent/sessions',
  Advanced: '/api/agent/advanced',
  Draft: '/api/agent/draft',
  Submission: '/api/agent/submission',
  Steer: (id: string) => `/api/agent/sessions/${encodeURIComponent(id)}/steer`,
  Chat: '/api/agent/chat',
  Config: '/api/agent/config',
  ModelRequest: '/api/agent/model-request',
  ExportProviders: '/api/agent/export-providers',
  Permission: '/api/agent/permission',
  Recovery: '/api/agent/recovery',
  Subagents: '/api/agent/subagents',
  Skills: '/api/agent/skills',
  Memory: '/api/agent/memory',
  MemoryStats: '/api/agent/memory/stats',
  MemoryRaw: '/api/agent/memory/raw',
  MemoryEnabled: '/api/agent/memory/enabled',
  Persona: '/api/agent/memory/persona',
  Session: (id: string) => `/api/agent/sessions/${encodeURIComponent(id)}`,
  Stop: (id: string) => `/api/agent/sessions/${encodeURIComponent(id)}/stop`,
  Approval: (id: string) => `/api/agent/sessions/${encodeURIComponent(id)}/approval`,
  Office: (id: string) => `/api/agent/sessions/${encodeURIComponent(id)}/office`,
} as const;

export const AgentEvent = {
  Session: 'session',
  Accepted: 'accepted',
  Advanced: 'advanced',
  UserMessage: 'userMessage',
  Delivery: 'delivery',
  Connection: 'connection',
  Delta: 'delta',
  Tool: 'tool',
  Approval: 'approval',
  Office: 'office',
  Done: 'done',
  Error: 'error',
} as const;
export type AgentEvent = typeof AgentEvent[keyof typeof AgentEvent];

export const AgentRole = { System: 'system', User: 'user', Assistant: 'assistant', ToolUse: 'tool_use', ToolResult: 'tool_result' } as const;
export type AgentRole = typeof AgentRole[keyof typeof AgentRole];

export const AgentEngine = { Dsh: 'dsh' } as const;
export type AgentEngine = typeof AgentEngine[keyof typeof AgentEngine];
export const SubagentAction = {
  List: 'list', History: 'history', ByAgent: 'byAgent', Delete: 'delete',
} as const;

export const AgentError = {
  NotConfigured: 'NOT_CONFIGURED',
  InvalidConfig: 'INVALID_CONFIG',
  InvalidInput: 'INVALID_INPUT',
  NotFound: 'SESSION_NOT_FOUND',
  Busy: 'SESSION_BUSY',
  NoTurn: 'NO_ACTIVE_TURN',
  Expired: 'APPROVAL_EXPIRED',
  Provider: 'PROVIDER_ERROR',
  Auth: 'AUTH_FAILED',
  RateLimit: 'RATE_LIMITED',
  Budget: ManagedWeb.Budget,
  Network: 'NETWORK_ERROR',
  Cancelled: 'CANCELLED',
  OfficeTimeout: 'OFFICE_TIMEOUT',
  DshUnavailable: 'DSH_UNAVAILABLE',
  TooManySteps: 'TOO_MANY_STEPS',
} as const;
export type AgentError = typeof AgentError[keyof typeof AgentError];

export interface AgentMessage {
  role: AgentRole;
  content: string;
  messageId?: string;
  timestamp?: number;
  metadata?: {
    kind?: string;
    messageVersion?: import('../../shared/cowork/messageEdit').CoworkMessageVersionInfo;
    selectedTextSnippets?: import('../../shared/cowork/selectedText').CoworkSelectedTextSnippet[];
    imageAttachmentPreviews?: import('../../shared/cowork/imageAttachments').CoworkImageAttachmentPreview[];
    toolResult?: string;
    isError?: boolean;
    isGenerating?: boolean;
    modelChange?: CoworkModelChange;
    requestId?: string;
    dshDelivery?: DshDeliveryOutcome | null;
    steer?: boolean;
    clientSteerId?: string;
    toolName?: string; toolUseId?: string | null; toolInput?: Record<string, unknown>; subagentRunId?: string;
  };
}
export interface AgentSkill { id: string; name: string; description: string; enabled: boolean }
export interface AgentApproval {
  id: string;
  tool: string;
  detail: string;
  toolInput?: Record<string, unknown>;
  toolUseId?: string | null;
  approval?: ApprovalState;
}
export interface AgentSessionSummary {
  source?: CoworkSessionSource | null;
  goal?: CoworkGoal | null;
  createdAt?: number;
  pinOrder?: number | null;
  id: string;
  title: string;
  updatedAt: number;
  running: boolean;
  filePath?: string;
  cwd?: string;
  status?: CoworkSessionStatus;
  pinned?: boolean;
  agentId?: string;
  imPlatform?: Platform | null;
  modelOverride?: string | null;
  thinkingLevel?: import('../../shared/providers/modelThinking').ModelThinkingLevel | '';
  scheduledTaskId?: string | null;
}
export interface AgentSession extends AgentSessionSummary {
  claudeSessionId?: string | null;
  messages: AgentMessage[];
  approval?: AgentApproval;
}
