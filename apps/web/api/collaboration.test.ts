import { expect, test, vi } from 'vitest';

import { Decision, type Run, Specialist, State } from '../contract';
import type { Agent } from './agent';
import { approvalQueue, consult, mcpReceipts, validTeam } from './collaboration';
import { Tool } from './workspace';

const run = { id: 'run', prompt: 'request', session: 'parent', taskId: null } as Run;

test('MCP receipts must confirm each external call, including parallel calls', () => {
  const receipts = mcpReceipts();
  receipts.sent('a');
  receipts.sent('b');
  receipts.receive({ message: { toolCallId: 'b' } });
  receipts.receive({ callId: 'wrong' });
  expect(receipts.uncertain()).toBe(true);
  receipts.receive({ message: { callId: 'a', isError: false } });
  expect(receipts.uncertain()).toBe(false);
  receipts.sent('c');
  receipts.receive({ callId: 'c', isError: true });
  expect(receipts.uncertain()).toBe(true);
});

test('approval is bound to one run, single use, denied on expiry and revoked on cancel', async () => {
  vi.useFakeTimers();
  try {
    const record = vi.fn();
    const queue = approvalQueue(record);
    const controller = new AbortController();
    const ask = () => queue.ask(run, controller.signal, Tool.write, { content: 'private' });
    const answer = ask();
    const [{ id }] = queue.list();
    expect(queue.decide(id, 'wrong', Decision.allow)).toBe(false);
    expect(queue.decide(id, run.id, true)).toBe(false);
    expect(queue.decide(id, run.id, Decision.allow)).toBe(true);
    expect(await answer).toBe(true);
    expect(queue.decide(id, run.id, Decision.allow)).toBe(false);
    const reject = ask();
    queue.decide(queue.list()[0].id, run.id, Decision.deny);
    expect(await reject).toBe(false);
    const timeout = ask();
    vi.advanceTimersByTime(60000);
    expect(await timeout).toBe(false);
    expect(record).toHaveBeenLastCalledWith(run.id, Tool.write, Decision.timeout, expect.any(String));
    const stopped = ask();
    controller.abort();
    expect(await stopped).toBe(false);
    expect(queue.list()).toEqual([]);
    expect(JSON.stringify(record.mock.calls)).not.toContain('private');
  } finally { vi.useRealTimers(); }
});

test('specialists work concurrently in separate read-only sessions and clean up after failure', async () => {
  const team = [Specialist.analyst, Specialist.reviewer];
  expect(validTeam(team)).toBe(true);
  expect(validTeam(['unknown'])).toBe(false);
  expect(validTeam([team[0], team[0]])).toBe(false);
  const checks: boolean[] = [];
  const seen: string[] = [];
  let number = 0;
  const remove = vi.fn(async () => ({}));
  const agent: Pick<Agent, 'create' | 'run' | 'remove'> = {
    create: async () => String(++number), remove,
    async *run(id, _prompt, _signal, _request, _dispatch, _accept, _observe, _context, _model, _meter, authorize, readOnly) {
      seen.push(id);
      checks.push(!!readOnly, await authorize!(Tool.read, {}), !await authorize!(Tool.write, {}),
        !await authorize!('mcp__sample__echo', {}), seen.length === 2);
      if (id === '2') throw new Error('error');
      yield 'findings';
    },
  };
  const record = vi.fn();
  const result = await consult(agent, team, 'task', new AbortController().signal, 'default', vi.fn(), record);
  expect(seen).toEqual(['1','2']);
  expect(checks).toEqual(Array(10).fill(true));
  expect(remove).toHaveBeenCalledTimes(2);
  expect(result).toContain('findings');
  expect(record).toHaveBeenCalledWith(Specialist.reviewer, State.failed);
});
