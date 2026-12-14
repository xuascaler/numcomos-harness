import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { describe, expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';

import { LocalSocket } from '../shared/localWeb/constants';
import { AgentEvent, AgentRoute } from './agent/constants';
import { Loopback } from './http';
import { attachAgentSocket, validSocket } from './socket';

describe('local chat websocket', () => {
  test('requires the exact local origin, port and app protocol', () => {
    const host = Loopback + ':5180';
    const headers = { host, origin: 'http://' + host, 'sec-websocket-protocol': LocalSocket.Protocol };
    expect(validSocket(headers, 5180)).toBe(true);
    expect(validSocket(headers, 5190)).toBe(false);
    expect(validSocket({ ...headers, origin: 'https://example.org' }, 5180)).toBe(false);
    expect(validSocket({ ...headers, origin: undefined }, 5180)).toBe(false);
    expect(validSocket({ ...headers, host: 'example.org:5180' }, 5180)).toBe(false);
    expect(validSocket({ host, origin: headers.origin }, 5180)).toBe(false);
  });

  test('only opens one chat turn for the requested agent, never a client-provided route', async () => {
    const server = createServer();
    const events = [{ type: AgentEvent.Delta, text: '本地编辑' }, { type: AgentEvent.Done }];
    const handler = vi.fn(async (_id: string, _request: Request) =>
      new Response(events.map(event => JSON.stringify(event)).join('\n')));
    const close = attachAgentSocket(server, handler);
    server.listen(0, Loopback);
    try {
      await once(server, 'listening');
      const host = Loopback + ':' + (server.address() as AddressInfo).port;
      const peer = new WebSocket('ws://' + host + LocalSocket.Path, LocalSocket.Protocol, { origin: 'http://' + host });
      const received: unknown[] = [];
      peer.on('message', data => received.push(JSON.parse(data.toString())));
      const end = once(peer, 'close');
      await once(peer, 'open');
      const input = { message: '你好' };
      const frame = JSON.stringify({ agentId: 'work', input, path: AgentRoute.Config });
      peer.send(frame);
      peer.send(frame);
      await end;
      expect(handler).toHaveBeenCalledTimes(1);
      const [id, request] = handler.mock.calls[0];
      expect(id).toBe('work');
      expect(new URL(request.url).pathname).toBe(AgentRoute.Chat);
      expect(await request.json()).toEqual(input);
      expect(received).toEqual(events);
    } finally {
      close();
      server.close();
    }
  });

  test('a busy transport drains large tool output in order instead of silently dropping the rest of the turn', async () => {
    const server = createServer();
    const events = [
      ...Array.from({ length: 48 }, (_, n) => ({ type: AgentEvent.Tool, n, detail: 'x'.repeat(120_000) })),
      { type: AgentEvent.Done },
    ];
    const close = attachAgentSocket(server, async () => new Response(events.map(e => JSON.stringify(e)).join('\n')));
    const busy = vi.spyOn(WebSocket.prototype, 'bufferedAmount', 'get').mockReturnValue(5 * 1024 * 1024);
    server.listen(0, Loopback);
    try {
      await once(server, 'listening');
      const host = Loopback + ':' + (server.address() as AddressInfo).port;
      const peer = new WebSocket('ws://' + host + LocalSocket.Path, LocalSocket.Protocol, { origin: 'http://' + host });
      const received: (string | number)[] = [];
      peer.on('message', data => {
        const { type, n } = JSON.parse(data.toString());
        received.push(n ?? type);
      });
      await once(peer, 'open');
      const end = once(peer, 'close');
      peer.send(JSON.stringify({ agentId: 'work', input: { message: 'test' } }));
      await end;
      expect(received).toEqual([...Array.from({ length: 48 }, (_, n) => n), AgentEvent.Done]);
    } finally {
      busy.mockRestore();
      close();
      server.close();
    }
  });
});
