import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { getDefaultCoworkProjectDirectory } from '../main/libs/coworkWorkingDirectory';
import { localHandler, Loopback } from './http';
import { managedWorker, prepareVolume } from './managed';
import { managedPolicy } from './managedPolicy';
import { attachAgentSocket } from './socket';
import { createWorkspaces } from './workspaces/api';

const home = resolve(process.env.LOBSTER_WEB_HOME || join(homedir(), '.lobsterai-web-local'));
const port = Number(process.env.LOBSTER_WEB_PORT ?? 5180);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid LOBSTER_WEB_PORT');
const defaultProject = process.env.LOBSTER_WEB_HOME ? undefined : getDefaultCoworkProjectDirectory();
// Acquire the port before opening SQLite. A duplicate launch must not mark
// sessions owned by the existing server as interrupted or start its jobs.
const server = createServer();
let status: () => { busy: boolean; due: number | null };
const managed = managedWorker(process.env, () => status());
if (managed) {
  prepareVolume('/data', managed.owner, home, process.env.LOBSTER_WEB_DISK!);
}
server.listen(port, managed ? '0.0.0.0' : Loopback, async () => {
  const policy = managed ? await managedPolicy(process.env) : undefined;
  const workspaces = createWorkspaces(home, managed ? undefined : process.env.LOBSTER_AGENT_DATA, process.env.LOBSTER_WEB_DISK, defaultProject, policy);
  if (managed) workspaces.prepare();
  status = workspaces.status;
  server.on('request', localHandler(join(__dirname, 'ui'), workspaces, managed));
  const closeSocket = attachAgentSocket(server, workspaces.forAgent, workspaces.onlineEditors, managed);
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    policy?.close();
    closeSocket();
    server.close();
    server.closeAllConnections();
    void workspaces.close().catch(() => {
      console.error('[LocalWeb] Workspace shutdown failed');
      process.exitCode = 1;
    }).finally(() => {
      if (process.connected) process.disconnect();
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  if (process.send) {
    process.once('disconnect', shutdown);
    process.send({ listening: true });
  }
  console.log('[LocalWeb] Listening on', managed ? '0.0.0.0' : Loopback, port);
  console.log('[LocalWeb] Data stored in', home);
});
