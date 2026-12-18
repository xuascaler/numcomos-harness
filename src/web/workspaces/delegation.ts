import { buildDshHostAgentSpecs } from '../../main/libs/dsh/dshAgentSync';
import type { DshHostAgentSpec, DshHostManager } from '../../main/libs/dsh/dshHostManager';
import { DshSubagentSessions } from '../../main/libs/dsh/dshSubagentSessions';
import { SubagentCollaborationMode } from '../../shared/agent/constants';
import { type AgentSkill, SubagentAction } from '../agent/constants';
import type { SessionStore } from '../agent/store';

export function buildRoster(
  store: SessionStore, skills: AgentSkill[], provider: string,
): DshHostAgentSpec[] {
  const { listAgents, workingDirectoryFor, agentId, getAgent, agent } = store.options;
  const profiles = listAgents?.();
  if (!profiles) {
    const current = getAgent?.() ?? agent;
    return [{
      id: agentId, name: current?.name || agentId, description: '', systemPrompt: current?.systemPrompt,
      enabled: true, workingDirectory: store.root, allowedSkillIds: current?.skillIds ?? null,
      collaborationMode: SubagentCollaborationMode.All, allowAgentIds: [],
    }];
  }
  const agents = profiles.filter(profile => profile.enabled).flatMap(profile => {
    // Only an explicitly configured directory overrides the parent session's cwd
    // during delegation. The global fallback applies to standalone chats only.
    if (!profile.workingDirectory?.trim()) return [{ ...profile, workingDirectory: '' }];
    try {
      const configured = workingDirectoryFor?.(profile.id) || profile.workingDirectory;
      return [{ ...profile, workingDirectory: configured }];
    } catch {
      // An unplugged external volume must not redirect a specialist into the caller's directory.
      return [];
    }
  });
  return buildDshHostAgentSpecs({
    agents, skills, resolveExplicitModel: profile => ({ provider, model: profile.model }),
  });
}

/** Desktop subagent storage reads the parent from cowork_sessions. Keep the browser's
 * existing conversation IDs and provide the same relational projection in chat.sqlite. */
export function prepareSubagentTables(store: SessionStore) {
  const { db } = store;
  db.exec(`
    CREATE TABLE IF NOT EXISTS cowork_sessions (
      id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      claude_session_id TEXT, agent_id TEXT NOT NULL, title TEXT, updated_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS subagent_runs (
      id TEXT PRIMARY KEY, parent_session_id TEXT NOT NULL REFERENCES cowork_sessions(id) ON DELETE CASCADE,
      session_key TEXT, child_cowork_session_id TEXT, agent_id TEXT, task TEXT, label TEXT,
      status TEXT, created_at INTEGER, ended_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS by_parent ON subagent_runs(parent_session_id);
    CREATE TABLE IF NOT EXISTS subagent_messages (
      id TEXT PRIMARY KEY, run_id TEXT REFERENCES subagent_runs(id) ON DELETE CASCADE,
      type TEXT, content TEXT, metadata TEXT, created_at INTEGER, sequence INTEGER
    );
    CREATE TRIGGER IF NOT EXISTS refresh_parent AFTER UPDATE ON sessions BEGIN
      UPDATE cowork_sessions SET claude_session_id=NEW.nativeId,title=NEW.title,updated_at=NEW.updatedAt WHERE id=NEW.id;
    END;
  `);
  db.prepare('INSERT OR IGNORE INTO cowork_sessions(id,claude_session_id,agent_id,title,updated_at) SELECT id,nativeId,agentId,title,updatedAt FROM sessions').run();
}

export function attachSubagents(store: SessionStore, host: DshHostManager, bridge: Pick<DshHostManager, 'setSubagentBindingHandler'> = host) {
  prepareSubagentTables(store);
  const { db } = store;
  // The host notifies all active adapters. Only the one owning this root
  // should handle a child's question, permission request or completion.
  class OwnedChildren extends DshSubagentSessions {
    override getOwningSessionId(nativeChildId: string) {
      const parent = super.getOwningSessionId(nativeChildId);
      return parent && store.row(parent) ? parent : undefined;
    }
  }
  const children = new OwnedChildren(db, host, id => store.messages(id));
  db.exec(`CREATE TRIGGER IF NOT EXISTS clear_bindings AFTER DELETE ON sessions BEGIN
    DELETE FROM dsh_subagent_agent_bindings WHERE root_cowork_session_id=OLD.id;
  END;`);
  bridge.setSubagentBindingHandler(record => {
    if (record.action === 'delete') children.deleteAgentBinding(record.childSessionId);
    else {
      if (!store.row(record.rootCoworkSessionId)) throw new Error('Unknown parent conversation');
      children.recordAgentBinding(record);
    }
  });
  return children;
}

export async function subagentRequest(
  children: DshSubagentSessions, data: Record<string, unknown>, busy: (id: string) => boolean, owns: (id: string) => boolean,
) {
  const { action, parentSessionId, agentId, runId, limit, offset } = data;
  const fail = () => Response.json({ success: false });
  try {
    if (action === SubagentAction.ByAgent && typeof agentId === 'string') {
      return Response.json({ success: true, ...children.listSubagentRunsByAgent(agentId, Number(limit), Number(offset)) });
    }
    if (typeof parentSessionId !== 'string' || !owns(parentSessionId)) return fail();
    if (action === SubagentAction.List) return Response.json({ success: true, runs: await children.listSubagentRuns(parentSessionId) });
    if (action === SubagentAction.History && typeof agentId === 'string') {
      return Response.json({ success: true, messages: await children.getSubTaskHistory(parentSessionId, agentId) });
    }
    if (action === SubagentAction.Delete && typeof runId === 'string') {
      const check = () => { if (busy(parentSessionId)) throw new Error('Parent is running'); };
      return Response.json({ success: true, deleted: await children.deleteSubagentSession(parentSessionId, runId, check) });
    }
  } catch { return fail(); }
  return fail();
}
