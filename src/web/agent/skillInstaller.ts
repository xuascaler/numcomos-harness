import { randomUUID } from 'node:crypto';

import type { HostToolProvider } from '../../main/libs/dsh/dshHostBridgeWiring';
import { createDshSkillInstallProvider } from '../../main/libs/dsh/dshSkillInstallTool';
import { ASK_USER_QUESTION_TOOL_NAME } from '../../shared/cowork/constants';
import { ConfirmationBehavior } from '../../shared/media/confirmation';
import type { SkillCatalog } from './skills';
import type { Turn } from './turn';

type BoundTurn = { turn: Turn; cwd: string; id: string };

/** Keep the desktop source resolver, audit choices and install contract. The
 * local web composer uploads attachments into the session working directory. */
export function createSkillInstaller(catalog: SkillCatalog, active: (id: string) => BoundTurn | undefined): HostToolProvider {
  function provider(bound?: BoundTurn) {
    return createDshSkillInstallProvider({
      manager: () => catalog,
      session: id => bound && bound.id === id ? { cwd: bound.cwd } : null,
      ask: async questions => {
        if (!bound || bound.turn.unattended || active(bound.id) !== bound) return null;
        const toolInput = { questions };
        const decision = await bound.turn.confirmRequest({
          id: randomUUID(), tool: ASK_USER_QUESTION_TOOL_NAME, detail: JSON.stringify(toolInput), toolInput,
        });
        if (decision.behavior !== ConfirmationBehavior.Allow || active(bound.id) !== bound) return null;
        const answers = decision.updatedInput?.answers;
        if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return null;
        return { behavior: ConfirmationBehavior.Allow, answers: answers as Record<string, string> };
      },
    });
  }

  return {
    listDescriptors: () => provider().listDescriptors().map(tool => ({ ...tool, timeoutMs: 150_000 })),
    execute(tool, args, context) {
      const bound = active(context.coworkSessionId ?? '');
      if (!bound || bound.turn.signal.aborted) throw new Error('No active session.');
      const signal = context.signal ? AbortSignal.any([bound.turn.signal, context.signal]) : bound.turn.signal;
      return provider(bound).execute(tool, args, { ...context, signal });
    },
  };
}
