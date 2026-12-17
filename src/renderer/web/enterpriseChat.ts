import { desktopRequestId } from '@shared/cowork/constants';

import { Action, type Frame, isActive, Observe, Progress, Route, type RunEvent, State, type Submission } from '../../../apps/web/contract';
import type { EnterpriseHost } from '../../../apps/web/renderer';
import { forget, receipt, remember } from '../../../apps/web/ui/submission';
import { AgentError, AgentEvent as Kind, AgentRole, type AgentSession } from '../../web/agent/constants';
import type { AgentEvent } from './protocol';

type Input = { submissionId: string; message: string; sessionId?: string };
type Dispatch = (event: AgentEvent) => Promise<void>;
type Flight = { run?: string; fresh: boolean; controller: AbortController; prompt: string; text: string; key: string; offset: number };
const flights = new Map<string, Flight>();
const wait = () => new Promise(resolve => setTimeout(resolve, 1000));

export function pendingChat(id: string) {
  return flights.get(id);
}

export async function stopChat(host: EnterpriseHost, id: string) {
  const flight = flights.get(id);
  if (!flight) throw new Error(AgentError.NoTurn);
  if (flight.run) await host.request(Route.runs + '/' + flight.run + '/' + Action.cancel, { method: 'POST' });
  flight.controller.abort();
}

export async function* frames(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let partial = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) { partial += decoder.decode(); break; }
      const lines = (partial + decoder.decode(value, { stream: true })).split('\n');
      partial = lines.pop()!;
      for (const line of lines) if (line.trim()) yield JSON.parse(line) as Frame;
    }
    if (partial.trim()) yield JSON.parse(partial) as Frame;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function lookup(host: EnterpriseHost, key: string): Promise<Submission> {
  // A dropped connection can precede the server committing the receipt. Retry reads only.
  for (let attempt = 0; ; attempt++) {
    try {
      return await (await host.request(Route.submissions, { headers: { 'Idempotency-Key': key } })).json();
    } catch (error) {
      if (attempt >= 3 || (error instanceof Response && error.status !== 404 && error.status < 500)) throw error;
      await wait();
    }
  }
}

// Reconcile a broken HTTP stream against ordered run events. Never submit a prompt twice.
async function replay(host: EnterpriseHost, flight: Flight, id: string, emit: Dispatch) {
  let after = 0, failures = 0, replayed = '';
  const signal = flight.controller.signal;
  while (!signal.aborted) {
    try {
      const response = await host.request(Route.runs + '/' + flight.run + '/events?after=' + after, {
        signal, headers: after ? { [Observe.request]: Observe.enabled } : {},
      });
      if (response.headers.has(Observe.sample)) throw new Error();
      const data: { deleted: boolean; session: string; status: Submission['status']; events: RunEvent[] } = await response.json();
      if (data.deleted || data.session !== id) return AgentError.NotFound;
      for (const event of data.events) {
        if (event.seq <= after) continue;
        if (event.kind === Progress.text) {
          replayed += event.text;
          if (replayed.length > flight.text.length) {
            if (!replayed.startsWith(flight.text)) return AgentError.Network;
            const text = replayed.slice(flight.text.length);
            flight.text = replayed;
            await emit({ type: Kind.Delta, text, messageId: id + '-' + (flight.offset + 1) });
          }
        }
        if (event.kind === Progress.guidance) host.progress({ active: true, guidance: JSON.parse(event.text) });
        if (event.kind === Progress.specialist) host.progress({ active: true, specialist: event.text });
        after = event.seq;
      }
      failures = 0;
      if (data.events.length >= 100) continue;
      if (!isActive(data.status)) {
        if (data.status === State.done) return;
        return data.status === State.cancelled ? AgentError.Cancelled : AgentError.Provider;
      }
    } catch {
      if (++failures >= 5) return AgentError.Network;
    }
    await wait();
  }
  return AgentError.Cancelled;
}

export async function submit(host: EnterpriseHost, input: Input, emit: Dispatch) {
  const key = input.submissionId.replace(/-/g, '');
  const controller = new AbortController();
  const flight: Flight = { controller, key, fresh: !input.sessionId, prompt: input.message, text: '', offset: 0 };
  let id = '';
  let failure: AgentError | undefined;
  let terminal = false;
  if (host.agent) remember(host.scope, key);
  const start = async (session: string, run?: string) => {
    if (!session || (input.sessionId && input.sessionId !== session) || flights.has(session)) throw new Error();
    id = session;
    flight.run = run;
    flights.set(id, flight);
    host.progress({ active: true, run });
    const requestId = desktopRequestId(input.submissionId);
    await emit({ type: Kind.Session, id, title: input.message.slice(0, 48), requestId, messageId: id + '-' + flight.offset });
    await emit({ type: Kind.Accepted, requestId });
  };
  try {
    const response = await host.request(Route.chat, {
      method: 'POST', signal: controller.signal, headers: { 'Idempotency-Key': key },
      body: JSON.stringify({ id: input.sessionId, prompt: input.message, team: host.team() }),
    });
    flight.offset = Number(response.headers.get('X-Lobster-Message-Offset'));
    await start(response.headers.get('X-Lobster-Session') ?? '', response.headers.get('X-Run-Id') ?? undefined);
    for await (const frame of frames(response.body!)) {
      if ('text' in frame) {
        flight.text += frame.text;
        await emit({ type: Kind.Delta, text: frame.text, messageId: id + '-' + (flight.offset + 1) });
      } else if ('guidance' in frame) host.progress({ active: true, guidance: frame.guidance });
      else if ('specialist' in frame) host.progress({ active: true, specialist: frame.specialist });
      else if ('error' in frame) { terminal = true; failure = AgentError.Provider; break; }
      else if (frame.id === id) { terminal = true; break; }
    }
    if (!terminal) throw new Error();
  } catch (error) {
    if (controller.signal.aborted) failure = AgentError.Cancelled;
    else if (error instanceof Response && error.status < 500) {
      terminal = true;
      failure = error.status === 429 ? AgentError.RateLimit : error.status === 409 ? AgentError.Busy : AgentError.Provider;
    } else if (host.agent) {
      try {
        if (!id) {
          const item = await lookup(host, key);
          if (item.prompt !== input.message) throw new Error();
          flight.offset = item.history.skipped * 2 + item.history.messages.length - (item.status === State.done ? 2 : 0);
          await start(item.session, item.id);
        }
        failure = flight.run ? await replay(host, flight, id, emit) : AgentError.Network;
        terminal = failure !== AgentError.Network;
      } catch { failure = AgentError.Network; }
    } else failure = AgentError.Network;
  } finally {
    if (id) flights.delete(id);
    if ((terminal || controller.signal.aborted) && receipt(host.scope) === key) forget();
    host.progress({ active: flights.size > 0 });
  }
  await emit(failure ? { type: Kind.Error, error: failure } : { type: Kind.Done });
}

// A reload only has a tab-scoped receipt. Reconcile on the server before showing the transcript.
export async function restore(host: EnterpriseHost, view: (id: string) => Promise<void>,
  stream?: (id: string, event: AgentEvent) => void) {
  const key = receipt(host.scope);
  if (!host.agent || !key) return;
  let session: string | undefined;
  let owned: Flight | undefined;
  try {
    const item = await lookup(host, key);
    session = item.session;
    if (flights.has(session) || receipt(host.scope) !== key) return;
    if (isActive(item.status)) {
      const flight: Flight = { controller: new AbortController(), run: item.id, key, fresh: !item.history.messages.length,
        offset: item.history.skipped * 2 + item.history.messages.length, text: '', prompt: item.prompt };
      flights.set(session, flight);
      owned = flight;
      host.progress({ active: true, run: item.id });
      const id = session;
      if (stream) await view(id);
      const failure = await replay(host, flight, id, async event => stream?.(id, event));
      flights.delete(session);
      if (stream) stream(id, failure ? { type: Kind.Error, error: failure } : { type: Kind.Done });
      if (failure === AgentError.Network) return;
      if (receipt(host.scope) === key) forget();
      if (stream || failure) return;
    }
    if (receipt(host.scope) === key) forget();
    await view(session);
  } catch (error) {
    if (error instanceof Response && error.status === 404 && receipt(host.scope) === key) forget();
    console.warn('[EnterpriseWeb] Could not restore the last run');
  } finally {
    if (session && owned && flights.get(session) === owned) flights.delete(session);
    host.progress({ active: flights.size > 0 });
  }
}

export function mergePending(row: AgentSession) {
  const active = flights.get(row.id);
  if (!active) return row;
  row.running = true;
  row.messages.push({ role: AgentRole.User, content: active.prompt, messageId: row.id + '-' + active.offset });
  if (active.text) row.messages.push({ role: AgentRole.Assistant, content: active.text, messageId: row.id + '-' + (active.offset + 1) });
  return row;
}
