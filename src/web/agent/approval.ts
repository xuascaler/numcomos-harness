import type { PermissionRequest, PermissionResult } from '../../main/libs/agentEngine/types';
import { canAllowApprovalForSession, isSandboxApproval } from '../../shared/cowork/approval';
import { DshApprovalPermissionAction, parseDshPermissionPreset } from '../../shared/dshEngine/hostConstants';
import type { AgentApproval } from './constants';

export function toApproval(request: PermissionRequest): AgentApproval {
  const { requestId: id, toolName: tool, toolInput, toolUseId, approval } = request;
  return { id, tool, detail: JSON.stringify(toolInput), toolInput, toolUseId, approval };
}

export function permissionResult(pending: AgentApproval | undefined, allow: unknown, input?: unknown): PermissionResult | undefined {
  if (!pending || typeof allow !== 'boolean') return;
  const result = input as PermissionResult | undefined;
  if (result !== undefined && result?.behavior !== (allow ? 'allow' : 'deny')) return;
  if (!allow) return { behavior: 'deny', message: result?.behavior === 'deny' && typeof result.message === 'string'
    ? result.message : 'User declined.', interrupt: result?.behavior === 'deny' && result.interrupt === true };
  if (!result || result.behavior !== 'allow') return { behavior: 'allow' };
  const { updatedInput, updatedPermissions } = result;
  if (updatedInput !== undefined && (!updatedInput || typeof updatedInput !== 'object' || Array.isArray(updatedInput))) return;
  if (updatedPermissions !== undefined) {
    if (!Array.isArray(updatedPermissions)) return;
    for (const entry of updatedPermissions) {
      if (entry?.type === DshApprovalPermissionAction.AllowSession) {
        const args = pending.toolInput ?? {};
        const scope = typeof args.approvalScopeKey === 'string' ? args.approvalScopeKey : '';
        if ((entry.scope && entry.scope !== scope) || !canAllowApprovalForSession(scope, args.dangerLevel,
          isSandboxApproval(String(args.sandbox_permissions || args.sandboxPermissions || ''), String(args.reason || '')))) return;
      } else if (entry?.type !== DshApprovalPermissionAction.SetPermissionPreset || !parseDshPermissionPreset(entry.preset)) return;
    }
  }
  return { behavior: 'allow', updatedInput, updatedPermissions };
}
