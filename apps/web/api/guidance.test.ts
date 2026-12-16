import { DatabaseSync } from 'node:sqlite';

import { expect, test, vi } from 'vitest';

import type { DshTypertClient } from '../../../src/main/libs/dsh/dshTypertClient';
import { GuidanceState, Progress } from '../contract';
import { dshSteering } from './dshSteering';
import { guidanceJournal } from './guidance';

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE run_events(seq INTEGER PRIMARY KEY,runId TEXT,kind TEXT,text TEXT)');
  const journal = () => guidanceJournal(db, (id, kind, text) =>
    db.prepare('INSERT INTO run_events(runId,kind,text) VALUES(?,?,?)').run(id, kind, text));
  const states = () => db.prepare('SELECT text FROM run_events WHERE kind=? ORDER BY seq').all(Progress.guidance)
    .map(row => JSON.parse(String(row.text)).status);
  const store = journal();
  const receive = (key = 'key') => store.receive('run', key, 'constraint', true);
  const promptSession = vi.fn(async (_args: { requestId: string }, guard: () => void) => {
    guard();
    return { accepted: true };
  });
  const callOps = vi.fn(async () => ({ accepted: true, status: 'queued' }));
  const channel = store.channel('run', () => true);
  const native = dshSteering({ promptSession, callOps } as unknown as DshTypertClient, 'session', 'root',
    new AbortController().signal, channel);
  return { db, journal, store, states, receive, promptSession, callOps, native };
}

test('only the exact consumed request followed by an assistant response proves delivery across turn/end', async () => {
  const { db, native, receive, states, promptSession, store } = fixture();
  try {
    receive();
    native.connect();
    const id = promptSession.mock.calls[0][0].requestId;
    expect(await native.more()).toBe(true);
    native.user({ kind: 'user', rpcId: 'other' });
    native.assistant();
    expect(states()).toEqual([GuidanceState.received]);
    native.user({ kind: 'user', rpcId: id });
    expect(states()).toEqual([GuidanceState.received]);
    native.assistant();
    native.assistant();
    expect(await native.more()).toBe(false);
    native.close();
    store.finish('run');
    expect(states()).toEqual([GuidanceState.received, GuidanceState.delivered]);
    expect(store.prompt('run', 'initial')).toBe('initial\n\nconstraint');
    expect(promptSession).toHaveBeenCalledTimes(1);
  } finally { db.close(); }
});

test('cancel before dispatch, native rejection and a crash after dispatch have distinct evidence', async () => {
  const { db, store, journal, native, receive, states, promptSession } = fixture();
  try {
    receive();
    store.finish('run');
    expect(states().at(-1)).toBe(GuidanceState.undelivered);
    promptSession.mockResolvedValueOnce({ accepted: false });
    native.connect();
    receive('rejected');
    expect(await native.more()).toBe(false);
    expect(states().at(-1)).toBe(GuidanceState.undelivered);
    native.connect();
    receive('lost');
    const recovered = journal();
    const send = vi.fn();
    recovered.channel('run', () => true).connect(send);
    expect(send).not.toHaveBeenCalled();
    recovered.finish('run');
    expect(states().at(-1)).toBe(GuidanceState.uncertain);
    expect(recovered.prompt('run', 'initial')).toBe('initial');
    expect(promptSession).toHaveBeenCalledTimes(2);
  } finally { db.close(); }
});

test('pending constraints are bounded and a cancelled job never flushes its queue', () => {
  const { db, store, receive } = fixture();
  try {
    for (let i = 0; i < 8; i++) expect(receive(String(i))).toBeDefined();
    expect(receive('ninth')).toBeUndefined();
    const send = vi.fn();
    store.channel('run', () => false).connect(send);
    expect(send).not.toHaveBeenCalled();
  } finally { db.close(); }
});
