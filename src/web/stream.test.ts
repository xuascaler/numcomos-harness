import { describe, expect, test } from 'vitest';

import { AgentEvent } from './agent/constants';
import { agentEvents } from './stream';

describe('local web chat events', () => {
  test('decodes split Unicode, multiple frames per packet and the final frame without a newline', async () => {
    const expected = [{ type: AgentEvent.Delta, text: '编辑' }, { type: AgentEvent.Done }];
    const bytes = new TextEncoder().encode(expected.map(event => JSON.stringify(event)).join('\n\n'));
    const body = new ReadableStream<Uint8Array>({ start(controller) {
      const split = bytes.indexOf(0xe7) + 1;
      controller.enqueue(bytes.slice(0, split));
      controller.enqueue(bytes.slice(split));
      controller.close();
    } });
    const actual = [];
    for await (const event of agentEvents(body)) actual.push(event);
    expect(actual).toEqual(expected);
  });

  test('does not skip corrupt frames', async () => {
    const body = new Response('not json\n').body!;
    await expect(agentEvents(body).next()).rejects.toThrow();
  });
});
