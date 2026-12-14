import type { ContextMaintenanceEvent } from '@shared/cowork/contextMaintenance';
import type { CoworkGoal } from '@shared/cowork/goal';
import type { WebModelCatalog } from '@shared/localWeb/models';
import type { OfficeAgentRequest } from '@shared/office/core/officeFile';

import { type AgentApproval as Approval, AgentEvent as EventKind, type AgentMessage, type AgentSessionSummary as Summary } from '../../web/agent/constants';
import type { CoworkContextUsage } from '../types/cowork';

export interface Catalog extends WebModelCatalog { sessions: Summary[]; engine: string }
export type AgentEvent =
  | { type: typeof EventKind.Advanced; goal?: CoworkGoal | null; usage?: CoworkContextUsage; maintenance?: ContextMaintenanceEvent }
  | { type: typeof EventKind.Session; id: string; title: string; cwd?: string; messageId?: string; requestId?: string; retry?: boolean }
  | { type: typeof EventKind.Accepted; requestId: string }
  | { type: typeof EventKind.UserMessage | typeof EventKind.Delivery; message: AgentMessage }
  | { type: typeof EventKind.Delta; text: string; messageId?: string }
  | { type: typeof EventKind.Connection }
  | { type: typeof EventKind.Tool; tool: string; detail: string; message?: AgentMessage }
  | ({ type: typeof EventKind.Approval } & Approval)
  | { type: typeof EventKind.Done }
  | { type: typeof EventKind.Error; error: string }
  | { type: typeof EventKind.Office; filePath: string; request: OfficeAgentRequest };
