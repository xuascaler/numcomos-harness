import type { CoworkMessage } from '../../main/coworkStore';
import { type AgentMessage, AgentRole } from './constants';

const MAX_TOOL_CHARS = 128_000;
const secret = /^(?:authorization|proxy-authorization|cookie|set-cookie|api[_-]?key|password|token|(?:access|refresh|id)[_-]?token|secret|client[_-]?secret)$/i;

function displayText(text: string) {
  return text.slice(0, MAX_TOOL_CHARS)
    .replace(/(Bearer\s+|\b(?:password|api[_-]?key|access[_-]?token|refresh[_-]?token)\s*[=:]\s*)[^\s"&,]+/gi, '$1***')
    .replace(/("(?:password|api[_-]?key|token|authorization|cookie|secret)"\s*:\s*")[^"]+/gi, '$1***');
}

function toolInputForDisplay(value?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!value) return;
  const encoded = JSON.stringify(value, (key, item: unknown) => secret.test(key) ? '***'
    : typeof item === 'string' ? displayText(item) : item);
  return encoded.length > MAX_TOOL_CHARS ? { preview: encoded.slice(0, MAX_TOOL_CHARS) } : JSON.parse(encoded);
}

// Only renderer-facing fields are projected. Keep native traces, internal model
// reasoning, raw image originals and credentials out of chat history responses.
export function sessionMessage(message: CoworkMessage): AgentMessage | undefined {
  const { id: messageId, type: role, content, timestamp, metadata: meta } = message;
  if (meta?.isThinking) return;
  const item = { messageId, role, content, timestamp };
  if (role === AgentRole.ToolUse || role === AgentRole.ToolResult) {
    const metadata = {
      toolName: meta?.toolName, toolUseId: meta?.toolUseId, toolInput: toolInputForDisplay(meta?.toolInput),
      toolResult: typeof meta?.toolResult === 'string' ? displayText(meta.toolResult) : undefined,
      isError: meta?.isError, isGenerating: meta?.isGenerating,
      subagentRunId: typeof meta?.subagentRunId === 'string' ? meta.subagentRunId : undefined,
    };
    return { ...item, content: displayText(content), metadata };
  }
  if (role === AgentRole.System && (typeof meta?.kind === 'string' || meta?.modelChange)) {
    const metadata = { kind: typeof meta.kind === 'string' ? meta.kind : undefined, modelChange: meta.modelChange,
      mode: meta.mode, status: meta.status, compacted: meta.compacted, summary: meta.summary };
    return { ...item, metadata };
  }
  if (role === AgentRole.User) {
    const metadata = {
      requestId: typeof meta?.requestId === 'string' ? meta.requestId : undefined,
      dshDelivery: meta?.dshDelivery, clientSteerId: typeof meta?.clientSteerId === 'string' ? meta.clientSteerId : undefined,
      steer: meta?.steer === true || undefined, goalSetting: meta?.goalSetting, messageVersion: meta?.messageVersion,
      imageAttachmentPreviews: meta?.imageAttachmentPreviews, selectedTextSnippets: meta?.selectedTextSnippets, skillIds: meta?.skillIds,
      kitIds: meta?.kitIds, kitReferences: meta?.kitReferences,
    };
    return { ...item, metadata };
  }
  if (role === AgentRole.Assistant) return { ...item, metadata: meta?.messageVersion ? { messageVersion: meta.messageVersion } : undefined };
}
