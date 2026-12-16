import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

import { type Guidance, guidanceLimit, GuidanceState, Progress } from '../contract';

type Send = (id: string, text: string, settle: (status: GuidanceState) => void) => void;
export type Steering = { connect: (send: Send) => void; disconnect: () => void };

// Keep the receipts in the same journal as the answer. Deleting a session erases both.
export function guidanceJournal(db: DatabaseSync, emit: (run: string, kind: string, text: string) => void) {
  db.exec('CREATE INDEX IF NOT EXISTS event_kind ON run_events(runId,kind,seq)');
  const active = new Map<string, Send>();
  function read(run: string) {
    const items = new Map<string, Guidance>();
    const sent = new Set<string>();
    for (const row of db.prepare('SELECT kind,text FROM run_events WHERE runId=? AND kind IN (?,?) ORDER BY seq')
      .all(run, Progress.guidance, Progress.sending)) {
      if (row.kind === Progress.sending) sent.add(String(row.text));
      else {
        const item: Guidance = JSON.parse(String(row.text));
        items.set(item.id, item);
      }
    }
    return { items, sent };
  }
  function record(run: string, item: Guidance) {
    emit(run, Progress.guidance, JSON.stringify(item));
    return item;
  }
  function dispatch(run: string, item: Guidance, send: Send) {
    emit(run, Progress.sending, item.id);
    send(randomUUID(), item.text, status => {
      if (active.get(run) !== send || read(run).items.get(item.id)?.status !== GuidanceState.received) return;
      record(run, { ...item, status });
    });
  }
  function receive(run: string, id: string, input: unknown, allowed: boolean) {
    if (typeof input !== 'string' || !input.trim() || input.length > guidanceLimit) throw new SyntaxError();
    const text = input.trim();
    const { items } = read(run);
    const old = items.get(id);
    if (old) return old.text === text ? old : undefined;
    if (!allowed || items.size >= 8) return;
    const item = record(run, { id, text, status: GuidanceState.received });
    const send = active.get(run);
    if (send) dispatch(run, item, send);
    return item;
  }
  function channel(run: string, running: () => boolean): Steering {
    return {
      connect(send) {
        if (!running()) return;
        active.set(run, send);
        const { items, sent } = read(run);
        for (const item of items.values()) {
          if (item.status === GuidanceState.received && !sent.has(item.id)) dispatch(run, item, send);
        }
      },
      disconnect() { active.delete(run); },
    };
  }
  function finish(run: string) {
    active.delete(run);
    const { items, sent } = read(run);
    for (const item of items.values()) {
      if (item.status === GuidanceState.received) {
        record(run, { ...item, status: sent.has(item.id) ? GuidanceState.uncertain : GuidanceState.undelivered });
      }
    }
  }
  function prompt(run: string, original: string) {
    const delivered = [...read(run).items.values()].filter(item => item.status === GuidanceState.delivered);
    return [original, ...delivered.map(item => item.text)].join('\n\n');
  }
  return { receive, channel, finish, prompt };
}
