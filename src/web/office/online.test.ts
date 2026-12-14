import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import { join } from 'node:path';

import { expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';

import { LocalSocket } from '../../shared/localWeb/constants';
import { SHEET_EDITOR, WORD_EDITOR } from '../../shared/office/editors';
import { Turn } from '../agent/turn';
import { Loopback } from '../http';
import { attachAgentSocket } from '../socket';
import { createOfficeApi } from './api';
import { OfficeFrame, OfficeRoute, OfficeSocketPath, type OnlineOfficeCall } from './constants';
import { OnlineEditors } from './online';

const name = 'report.docx';
const read = WORD_EDITOR.agent.guidance.readTool;
const edit = WORD_EDITOR.agent.guidance.editTool;

test('scheduled edits follow the exact file and handle, validate prior reads and cannot cross tabs', async () => {
  const home = await fs.mkdtemp(join(os.tmpdir(), 'scheduled-editors-'));
  const editors = new OnlineEditors();
  const server = createServer();
  const dispatch = vi.fn();
  const close = attachAgentSocket(server, dispatch, editors);
  const sockets: WebSocket[] = [];
  try {
    server.listen(0, Loopback);
    await once(server, 'listening');
    const host = Loopback + ':' + (server.address() as AddressInfo).port;
    async function tab() {
      const ws = new WebSocket('ws://' + host + OfficeSocketPath, LocalSocket.Protocol, { origin: 'http://' + host });
      sockets.push(ws);
      await once(ws, 'open');
      return ws;
    }
    async function register(ws: WebSocket, ...handles: string[]) {
      ws.send(JSON.stringify({ type: OfficeFrame.Ready, handles }));
      ws.ping();
      await once(ws, 'pong');
    }
    async function open(root: string) {
      await fs.mkdir(root);
      const api = createOfficeApi(root, undefined, editors);
      const post = async (route: string) =>
        (await api(new Request('http://localhost' + route + '?filePath=' + name, { method: 'POST' }))).json();
      await post(OfficeRoute.Create);
      return (await post(OfficeRoute.Open)).value.sessionId as string;
    }
    const primary = join(await fs.realpath(home), 'primary');
    const first = await open(primary);
    const other = await open(join(home, 'other'));
    expect(editors.forRun('main', () => primary)).toBeUndefined();
    const a = await tab();
    const b = await tab();
    await register(a, other);
    await register(b, first);
    const run = () => new Turn('', () => {}, true, editors.forRun('main', () => primary));
    const turn = run();
    expect(turn.tools.map(tool => tool.name)).toContain(read);
    expect((await turn.execute(edit, { path: name })).isError).toBe(true);
    expect((await turn.execute(read, { path: '../other/' + name })).isError).toBe(true);
    expect((await turn.execute(SHEET_EDITOR.agent.guidance.readTool, { path: name })).isError).toBe(true);
    const nextCall = async (): Promise<OnlineOfficeCall> => JSON.parse((await once(b, 'message'))[0].toString());
    const call = nextCall();
    const reading = turn.execute(read, { path: name });
    const { request, handleId } = await call;
    expect(handleId).toBe(first);
    expect(request.args.path).toBe(join(primary, name));
    const reply = (requestId: string, revision: number) => JSON.stringify({
      type: OfficeFrame.Done, requestId, handleId, result: { content: [{ type: 'text', text: JSON.stringify({ revision }) }] },
    });
    // Even a valid reply with a known request id must come from the selected tab.
    a.send(reply(request.requestId, 99));
    await register(a, other);
    b.send(reply(request.requestId, 2));
    expect((await reading).content[0].text).toContain('2');
    expect((await turn.execute(edit, { path: name, expectedRevision: 3 })).isError).toBe(true);
    expect((await run().execute(edit, { path: name, expectedRevision: 2 })).isError).toBe(true);
    const editing = turn.execute(edit, { path: join(primary, name) });
    const update = await nextCall();
    expect(update.request.args.expectedRevision).toBe(2);
    b.send(reply(update.request.requestId, 3));
    expect((await editing).isError).toBeUndefined();
    editors.release(first);
    expect((await turn.execute(edit, { path: name, expectedRevision: 3 })).isError).toBe(true);
    expect(dispatch).not.toHaveBeenCalled();

    const fresh = run();
    const opened = once(a, 'message');
    const pending = fresh.execute(read, { path: name });
    expect(JSON.parse((await opened)[0].toString()).handleId).toBeUndefined();
    fresh.controller.abort();
    expect((await pending).isError).toBe(true);
  } finally {
    sockets.forEach(ws => ws.terminate());
    close();
    server.close();
    await fs.rm(home, { recursive: true, force: true });
  }
});
