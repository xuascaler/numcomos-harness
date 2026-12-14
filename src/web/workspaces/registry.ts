import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  AgentId, AgentModelSelectionMode, AgentSource, DefaultAgentProfile, normalizeSubagentCollaborationMode,
} from '../../shared/agent/constants';
import { parseModelThinkingLevel } from '../../shared/providers/modelThinking';
import type { WorkspaceAgent } from './constants';

function string(value: unknown, maxLength: number) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' || value.length > maxLength || value.includes('\0')) throw new TypeError();
  return value;
}

function ids(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 512) throw new TypeError();
  return [...new Set(value.map(id => string(id, 256).trim()).filter(Boolean))];
}

function flag(value: unknown, fallback = false) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') throw new TypeError();
  return value;
}

// Only copy profile fields. Only the working directory is configurable, never the internal data location.
function profile(id: string, input: Record<string, unknown>, previous?: WorkspaceAgent): WorkspaceAgent {
  const record = { ...previous, ...input };
  const name = string(record.name, 128).trim();
  if (!name) throw new TypeError();
  const now = Date.now();
  return {
    id, name, isDefault: id === AgentId.Main,
    workingDirectory: string(record.workingDirectory, 8192).trim(),
    icon: string(record.icon, 1024 * 1024),
    description: string(record.description, 8_000),
    systemPrompt: string(record.systemPrompt, 128_000),
    identity: string(record.identity, 128_000),
    skillIds: ids(record.skillIds),
    subagentAllowAgentIds: ids(record.subagentAllowAgentIds),
    subagentCollaborationMode: normalizeSubagentCollaborationMode(record.subagentCollaborationMode),
    model: string(record.model, 512),
    modelSelectionMode: record.source !== AgentSource.Preset || id === AgentId.Main || record.modelSelectionMode !== AgentModelSelectionMode.Inherit
      ? AgentModelSelectionMode.Explicit : AgentModelSelectionMode.Inherit,
    thinkingLevel: parseModelThinkingLevel(record.thinkingLevel) ?? '',
    enabled: flag(record.enabled, true), pinned: flag(record.pinned),
    sortOrder: typeof record.sortOrder === 'number' && Number.isFinite(record.sortOrder) ? record.sortOrder : null,
    source: record.source === AgentSource.Preset ? AgentSource.Preset : AgentSource.Custom,
    presetId: string(record.presetId, 256),
    iconCustomized: flag(record.iconCustomized),
    presetRevision: typeof record.presetRevision === 'number' ? record.presetRevision : undefined,
    dismissedPresetRevision: typeof record.dismissedPresetRevision === 'number' ? record.dismissedPresetRevision : undefined,
    pinOrder: typeof record.pinOrder === 'number' ? record.pinOrder : null,
    createdAt: previous?.createdAt ?? now, updatedAt: now,
  };
}

export function createRegistry(home: string) {
  const db = new DatabaseSync(join(home, 'workspaces.sqlite'));
  db.exec('CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, profile TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0)');
  const insert = db.prepare('INSERT INTO agents(id,profile) VALUES (?,?)');
  const select = db.prepare('SELECT profile FROM agents WHERE id=? AND archived=0');
  const all = db.prepare('SELECT profile FROM agents WHERE archived=0 ORDER BY rowid');
  const update = db.prepare('UPDATE agents SET profile=? WHERE id=? AND archived=0');
  const archive = db.prepare('UPDATE agents SET archived=1 WHERE id=?');
  function find(id: string): WorkspaceAgent | undefined {
    const row = select.get(id);
    return row && JSON.parse(String(row.profile));
  }
  if (!find(AgentId.Main)) {
    insert.run(AgentId.Main, JSON.stringify(profile(AgentId.Main, { name: DefaultAgentProfile.Name, icon: '🦞' })));
  }
  return {
    find,
    list: (): WorkspaceAgent[] => all.all().map(row => JSON.parse(String(row.profile)) as WorkspaceAgent)
      .sort((a, b) => (a.sortOrder ?? Infinity) - (b.sortOrder ?? Infinity)),
    reorder(ids: string[]) {
      if (new Set(ids).size !== ids.length || ids.some(id => !find(id))) throw new TypeError();
      const rows = ids.map(id => find(id)!);
      db.exec('BEGIN IMMEDIATE');
      try {
        rows.forEach((row, sortOrder) => update.run(JSON.stringify({ ...row, sortOrder }), row.id));
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    save(input: Record<string, unknown>, previous?: WorkspaceAgent): WorkspaceAgent {
      const agent = profile(previous?.id ?? randomUUID(), input, previous);
      if (previous) update.run(JSON.stringify(agent), agent.id);
      else insert.run(agent.id, JSON.stringify(agent));
      return agent;
    },
    archive: (id: string) => archive.run(id),
    close: () => db.close(),
  };
}
