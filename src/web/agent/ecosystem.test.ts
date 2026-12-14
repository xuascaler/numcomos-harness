import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, onTestFinished, test, vi } from 'vitest';

import { AgentId } from '../../shared/agent/constants';
import { DSH_SESSION_ID_PREFIX } from '../../shared/dshEngine/hostConstants';
import { DshView } from '../../shared/localWeb/constants';
import type { WorkspaceAgent } from '../workspaces/constants';
import { DshViewTickets, workspaceSnapshot } from './ecosystem';
import { SessionStore } from './store';

const origin = 'http://127.0.0.1:5180';
const target = 'http://127.0.0.1:41234/?token=native-test';
const host = { isReady: () => true, getAuthenticatedWebUrl: () => target };

test('a local navigation can use a launch ticket once and only in the issuing origin', () => {
  const links = new DshViewTickets();
  const launch = links.issue(host, origin);
  expect(launch.path.startsWith(DshView.TicketPrefix)).toBe(true);
  expect(JSON.stringify(launch)).not.toContain('token');
  expect(links.consume(new URL(launch.path, 'http://localhost:5180'))).toBeUndefined();
  const location = new URL(launch.path, origin);
  expect(links.consume(location)).toBe(target);
  expect(links.consume(location)).toBeUndefined();
});

test('stale hosts, forged destinations and expired tickets cannot redirect', () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const links = new DshViewTickets();
  for (const address of ['https://example.test/?token=a', origin + '/?token=a', 'http://127.0.0.1:4521/']) {
    expect(() => links.issue({ ...host, getAuthenticatedWebUrl: () => address }, origin)).toThrow();
  }
  let address = target;
  const active = { ...host, getAuthenticatedWebUrl: () => address };
  const prior = links.issue(active, origin);
  address = target + '2';
  expect(links.consume(new URL(prior.path, origin))).toBeUndefined();
  const stale = links.issue(active, origin);
  vi.advanceTimersByTime(31_000);
  expect(links.consume(new URL(stale.path, origin))).toBeUndefined();
});

test('the DSH workspace index retains project overrides and filters unavailable, IM and scheduled histories', () => {
  const root = mkdtempSync(join(tmpdir(), 'web-dsh-view-'));
  const project = join(root, 'project');
  const store = new SessionStore(root, {
    agentId: AgentId.Main, dataDir: root,
    listAgents: () => [{ id: AgentId.Main, enabled: true }, { id: 'disabled', enabled: false }] as WorkspaceAgent[],
    workingDirectoryFor: () => root,
    resolveCwd: path => { if (path !== project) throw new Error('Unmounted'); return project; },
  });
  onTestFinished(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const add = store.db.prepare(`INSERT INTO sessions(id,title,cwd,nativeId,agentId,updatedAt,imPlatform,scheduled)
    VALUES(?,?,?,?,?,12,?,?)`);
  for (const id of ['main', 'other', 'missing', 'bot', 'job']) {
    add.run(id, id, id === 'missing' ? join(root, id) : project, DSH_SESSION_ID_PREFIX + id,
      id === 'other' ? 'disabled' : AgentId.Main, id === 'bot' ? 'im' : null, Number(id === 'job'));
  }
  const folders = new Set<string>();
  expect(workspaceSnapshot(store, folders)).toEqual([{ sessionId: 'main', cwd: project, updatedAt: 12 }]);
  expect([...folders]).toEqual([root, project]);
});
