import { expect, test } from 'vitest';

import { DshApprovalPermissionAction } from '../../shared/dshEngine/hostConstants';
import { toApproval } from './approval';
import { chatContext } from './attachments';
import { AgentRole } from './constants';
import { sessionMessage } from './messages';
import { Turn } from './turn';

test('a native question returns its answers and a session rule cannot name a different scope', async () => {
  const turn = new Turn('', () => {});
  const toolInput = { approvalScopeKey: 'one' };
  const prompt = turn.confirmRequest(toApproval({ requestId: 'ask', toolName: 'question', toolInput }));
  const selected = { behavior: 'allow', updatedInput: { answers: ['A'] } };
  expect(turn.decide('wrong', true, selected)).toBe(false);
  expect(turn.decide('ask', true, selected)).toBe(true);
  expect(await prompt).toMatchObject(selected);
  const permission = turn.confirmRequest(toApproval({ requestId: 'req', toolName: 'test', toolInput }));
  const grant = (scope: string) => ({ behavior: 'allow', updatedPermissions: [{ type: DshApprovalPermissionAction.AllowSession, scope }] });
  expect(turn.decide('req', true, grant('two'))).toBe(false);
  expect(turn.decide('req', true, grant('one'))).toBe(true);
  expect(await permission).toMatchObject(grant('one'));
});

test('images use the original validation, never client-provided privileged fields or retained paths', () => {
  const image = {
    name: 'dot.png', mimeType: 'image/png', localPath: '/etc/passwd', retainedOriginalPath: '/etc/passwd',
    base64Data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  };
  const input = { imageAttachments: [image], autoApprove: true, agentId: 'other', systemPrompt: 'Plan' };
  const { options, metadata } = chatContext(input, process.cwd(), true);
  expect(options.imageAttachments?.[0].base64Data).toEqual(image.base64Data);
  expect(metadata.imageAttachmentPreviews).toHaveLength(1);
  expect(JSON.stringify(options)).not.toContain('passwd');
  expect(options.autoApprove).toBeUndefined();
  expect(options.agentId).toBeUndefined();
  expect(() => chatContext(input, process.cwd(), false)).toThrow();
  expect(() => chatContext({ imageAttachments: [{ ...image, base64Data: 'ZmFrZQ==' }] }, process.cwd(), true)).toThrow();
});

test('preserves tool matching ids and version metadata and filters internal fields', () => {
  const base = { id: 'm', content: 'Bearer abc123', timestamp: 1 };
  const tool = sessionMessage({ ...base, type: AgentRole.ToolResult, metadata: {
    toolUseId: 'u1', toolInput: { password: 'secret123' }, toolResult: 'value', submissionOwner: 'owner',
  } });
  expect(tool?.metadata).toMatchObject({ toolUseId: 'u1', toolResult: 'value' });
  expect(JSON.stringify(tool)).not.toMatch(/secret123|abc123|owner/);
  expect(sessionMessage({ ...base, type: AgentRole.Assistant, metadata: { isThinking: true } })).toBeUndefined();
});
