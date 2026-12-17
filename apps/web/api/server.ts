import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';

import { readOpenAIChatStreamEvent, splitSseEvents } from '../../../src/main/libs/sse';
import { Action, type Frame, isActive, ModelRole, Progress, Role, Route, State, transferLimit } from '../contract';
import type { Agent } from './agent';
import { validTeam } from './collaboration';
import { previewSkill } from './extensions';
import { sampler } from './metrics';
import { officeBytes } from './office';
import { officeEditor } from './officeEditor';
import { officeEdits } from './officeEdits';
import { rendererAssets } from './rendererAssets';
import { atomic, Conflict, createRuns } from './runs';
import { sessions } from './sessions';
import { createTasks } from './tasks';
import { localPlugins } from './uiPlugins';

type Config = { gateway?: { key: string; endpoint: string }; database: string; token: string; model: string; endpoint: string; key: string; owner?: string };
const Method = { get: 'GET', post: 'POST', delete: 'DELETE' } as const;
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest();

async function bytes(req: IncomingMessage, limit: number) {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw new RangeError();
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

async function body(req: IncomingMessage) {
  return JSON.parse((await bytes(req, 2 ** 20)).toString());
}

async function* deltas(response: Response) {
  if (!response.body) throw new Error();
  let rest = '';
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    const input = rest + decoder.decode(chunk, { stream: true });
    // Preserve a CR when CRLF spans two TCP chunks.
    const trailing = input.endsWith('\r');
    const parsed = splitSseEvents(trailing ? input.slice(0, -1) : input);
    rest = parsed.rest + (trailing ? '\r' : '');
    if (rest.length > 2 ** 20) throw new Error();
    for (const event of parsed.events) {
      const delta = readOpenAIChatStreamEvent(event);
      if (delta.error) throw new Error();
      if (delta.done) return;
      if (delta.text) yield delta.text;
    }
  }
  throw new Error('Incomplete stream');
}

async function send(res: ServerResponse, frame: Frame, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!res.write(JSON.stringify(frame) + '\n')) await once(res, 'drain', { signal });
}

export function createBackend(config: Config, localUI = false, agent?: Agent) {
  const assets = localUI ? rendererAssets() : undefined;
  if (!/^\S{32,}$/.test(config.token) || !config.key || !config.model ||
      !/^https?:$/.test(new URL(config.endpoint).protocol)) throw new Error('Invalid server configuration');
  const db = new DatabaseSync(config.database);
  const plugins = config.owner ? undefined : localPlugins(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS turns (
      seq INTEGER PRIMARY KEY, session TEXT NOT NULL, prompt TEXT NOT NULL, answer TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS session_turns ON turns(session,seq);
    CREATE TABLE IF NOT EXISTS native_sessions (session TEXT PRIMARY KEY, native TEXT NOT NULL);
  `);
  const history = sessions(db);
  const active = new Set<string>();
  const native = (id: string) => db.prepare('SELECT native FROM native_sessions WHERE session=?').get(id)?.native;
  const provider = process.env.MODEL_PROVIDER_ID || new URL(config.endpoint).origin;
  const runs = createRuns(db, agent, config.model, provider);
  const edits = agent && officeEdits(db, runs, agent.files);
  const editor = agent && officeEditor(db, agent.files);
  const tasks = createTasks(db, runs);
  const sample = sampler(db, agent?.files.root ?? '.', runs.quota.status);
  const cleanup = () => {
    try { runs.compact(); }
    catch { console.error('[Web] History compaction failed'); }
  };
  cleanup();
  const maintenance = setInterval(cleanup, 60000);
  maintenance.unref();
  const defaultModel = config.model;
  let paused = false;
  let restarting = false;
  let skills = '';
  function recover() {
    runs.recover();
    runs.resume();
  }
  if (agent && !config.owner) recover();
  const generation = randomUUID();
  const tick = () => {
    if (agent?.ready()) void tasks.tick().catch(() => console.error('[Web] Scheduler failed'));
  };
  const timer = agent && !config.owner ? setInterval(tick, 2000) : undefined;
  let busy = 0;

  async function follow(id: string, res: ServerResponse, signal: AbortSignal) {
    res.setHeader('Content-Type', 'application/x-ndjson');
    res.setHeader('X-Run-Id', id);
    res.setHeader('X-Lobster-Session', runs.get(id)!.session);
    res.flushHeaders();
    let after = 0;
    while (!signal.aborted) {
      const run = runs.get(id)!;
      const events = runs.events(id, after);
      for (const event of events) {
        after = event.seq;
        if (event.kind === Progress.guidance) await send(res, { guidance: JSON.parse(event.text) }, signal);
        if (event.kind === Progress.specialist) await send(res, { specialist: event.text }, signal);
        if (event.kind === Progress.text) await send(res, { text: event.text }, signal);
      }
      if (events.length === 100) continue;
      if (!isActive(run.status)) {
        await send(res, run.status === State.done ? { id: run.session } : { error: true }, signal);
        res.end();
        return;
      }
      await delay(120, undefined, { signal });
    }
    res.end();
  }
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json');
    const reply = (status: number, value: unknown = {}) => {
      res.writeHead(status);
      res.end(JSON.stringify(value));
    };
    const { method, url = '' } = req;
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(180000)]);
    let lock: string | undefined;
    let counted = false;
    let release: (() => void) | undefined;
    try {
      const asset = method === Method.get ? assets?.(url) : undefined;
      if (asset) {
        res.setHeader('Content-Type', asset.type);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.end(asset.body);
        return;
      }
      if (method === Method.get && url === Route.live) return reply(200);
      if (!config.owner && method === Method.get && url === Route.auth) return reply(200, { managed: false });
      if (method === Method.get && url === Route.ready) {
        if (agent && !agent.ready()) return reply(503);
        db.prepare('SELECT seq FROM turns LIMIT 1').get();
        return reply(200);
      }
      if (!timingSafeEqual(digest(req.headers.authorization || ''), digest('Bearer ' + config.token))) {
        return reply(401);
      }
      if (config.owner) {
        if (restarting) return reply(503);
        if (req.headers['x-runtime-owner'] !== config.owner) return reply(403);
        const status = () => {
          const held = db.prepare('SELECT 1 FROM task_runs WHERE status IN (?,?,?) LIMIT 1')
            .get(State.running, State.cancelling, State.review);
          const due = db.prepare('SELECT min(due) AS n FROM tasks WHERE enabled=1 AND status NOT IN (?,?)')
            .get(State.review, State.running)?.n;
          return { owner: config.owner, generation, skills, paused, model: config.model, defaultModel,
            busy: !!held || busy > 0 || active.size > 0, due };
        };
        if (url === Route.control && method === Method.get) {
          if (!agent?.ready()) return reply(503);
          return reply(200, status());
        }
        if (req.headers['x-runtime-generation'] !== generation) return reply(409);
        if (url === Route.control && method === 'PUT' && agent) {
          const pins = await body(req);
          if (!Array.isArray(pins) || pins.length > 16 || pins.some(p =>
            typeof p?.content !== 'string' || digest(p.content).toString('hex') !== p.digest)) return reply(400);
          const chosen = req.headers['x-model-id'];
          const model = typeof chosen === 'string' ? decodeURIComponent(chosen) : defaultModel;
          if (!agent.models.includes(model)) return reply(409);
          paused = req.headers['x-paused'] === '1';
          config.model = model;
          runs.selectModel(model);
          agent.syncSkills(pins);
          if (!skills) recover();
          skills = digest(JSON.stringify(pins)).toString('hex');
          return reply(200);
        }
        if (!skills) return reply(503);
        if (url === Route.restart && method === Method.post) {
          if (status().busy) return reply(409);
          restarting = true;
          res.once('finish', () => server.close());
          return reply(200);
        }
        if (url === Route.control && method === Method.post) {
          if (!agent?.ready()) return reply(503);
          if (!paused) tick();
          return reply(200, { ...status(), metrics: sample(config.model, agent.models, agent.mcp.filter(m => m.enabled).length) });
        }
      }
      if (agent && url === Route.approvals) {
        if (method === Method.get) return reply(200, runs.approvals.list());
        if (method !== Method.post) return reply(405);
        const data = await body(req);
        if (!data || typeof data.id !== 'string' || typeof data.runId !== 'string') return reply(400);
        if (runs.get(data.runId)?.status !== State.running ||
          !runs.approvals.decide(data.id, data.runId, data.decision)) return reply(409);
        return reply(204);
      }
      if (url === Route.fork && method === Method.post) {
        const data = await body(req);
        if (!data || typeof data.id !== 'string' || !Number.isSafeInteger(data.turn) || data.turn < 1) return reply(400);
        if (active.has(data.id) || runs.blocked(data.id)) return reply(409);
        const child = randomUUID();
        atomic(db, () => {
          const copied = db.prepare(`INSERT INTO turns(session,prompt,answer)
            SELECT ?,prompt,answer FROM turns WHERE session=? ORDER BY seq LIMIT ?`).run(child, data.id, data.turn);
          if (copied.changes !== data.turn) throw new Conflict();
          db.prepare('INSERT INTO session_branches VALUES(?,?,?)').run(child, data.id, data.turn);
        });
        return reply(201, { id: child });
      }
      if (agent && url === Route.skillPreview && method === Method.post) {
        return reply(200, previewSkill(await bytes(req, 65536)));
      }
      if (agent && url === Route.extensions) {
        if (method === Method.get) return reply(200, agent.market.list());
        if (method !== Method.post) return reply(405);
        const input = await body(req);
        if (!input || typeof input !== 'object') return reply(400);
        if (busy || restarting || !agent.ready() || db.prepare('SELECT 1 FROM task_runs WHERE status IN (?,?) LIMIT 1')
          .get(State.running, State.cancelling)) return reply(409);
        busy++;
        counted = true;
        return reply(await agent.market.change(input));
      }
      if (url === Route.agent && method === Method.get) return reply(200, {
        scope: (config.owner ?? '') + '/' + history.scope, model: config.model, enabled: !!agent, ready: agent?.ready() ?? false, mcp: agent?.mcp,
        active: db.prepare('SELECT COUNT(*) AS n FROM task_runs WHERE status IN (?,?)')
          .get(State.running, State.cancelling)?.n,
      });
      const path = new URL(url, 'http://localhost');
      if (path.pathname === Route.uiPlugins) {
        if (!plugins) return reply(403);
        if (method === Method.get) return plugins.get(url, reply);
        if (method !== Method.post) return reply(405);
        const data = JSON.parse((await bytes(req, 65536)).toString());
        const result = atomic(db, () => plugins.update(data));
        return reply(result.status, result.snapshot);
      }
      const parts = path.pathname.split('/');
      const taskId = path.pathname.startsWith(Route.tasks + '/') && parts[4] === 'runs' ? parts[3] : null;
      const key = req.headers['idempotency-key'];
      if (key !== undefined && (typeof key !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(key))) return reply(400);
      if (method === Method.get && path.pathname === Route.submissions) {
        if (!key) return reply(400);
        const receipt = history.submission(key);
        return receipt ? reply(200, receipt) : reply(404);
      }
      if ((path.pathname === Route.runs || taskId) && method === Method.get) {
        const cursor = Number(path.searchParams.get('cursor') ?? Number.MAX_SAFE_INTEGER);
        if (!Number.isSafeInteger(cursor) || cursor < 1) return reply(400);
        return reply(200, runs.page(taskId, cursor));
      }
      if (taskId && agent && method === Method.post) {
        if (!key) return reply(400);
        return reply(202, { id: tasks.manual(taskId, key) });
      }
      if (path.pathname.startsWith(Route.runs + '/')) {
        const run = runs.get(parts[3]);
        if (!run) return reply(404);
        if (method === Method.get && parts[4] === 'files' && parts[5]) {
          const file = runs.file(run.id, parts[5]);
          return file ? reply(200, file) : reply(404);
        }
        if (method === Method.get && parts[4] === Action.events) {
          const after = Number(path.searchParams.get('after') ?? 0);
          if (!Number.isSafeInteger(after) || after < 0) return reply(400);
          return reply(200, { session: run.session, deleted: run.deleted, status: run.status,
            failure: run.failure, delivery: run.delivery, denied: run.denied, timeouts: run.timeouts,
            events: runs.events(run.id, after) });
        }
        if (method === Method.post && agent && parts[4] === Action.guidance && parts.length === 5) {
          if (!key) return reply(400);
          const input = await body(req);
          return reply(202, runs.guide(run.id, key, input?.text));
        }
        if (method === Method.post && agent && parts[4] === Action.cancel) {
          runs.cancel(run);
          return reply(202);
        }
        if (method === Method.post && agent && parts[4] === Action.acknowledge) {
          runs.acknowledge(run);
          return reply(204);
        }
      }
      if (edits && method === Method.post && url === Route.officePreview) {
        if (!key) return reply(400);
        if (busy >= 8) return reply(429);
        busy++;
        counted = true;
        return reply(200, await edits.preview(await body(req), key));
      }
      if (edits && method === Method.post && url === Route.officeApply) {
        const file = edits.apply(await body(req));
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'x-office-version': digest(file).toString('hex') });
        res.end(file);
        return;
      }
      if (editor && path.pathname === Route.editor && method === Method.post) {
        return reply(200, editor(path.searchParams, await bytes(req, transferLimit)));
      }
      if (agent && path.pathname === Route.office) {
        const name = path.searchParams.get('name') ?? '';
        if (method === Method.get) {
          const blank = path.searchParams.get('new') === '1';
          const file = officeBytes(name, blank ? undefined : agent.files.download(name));
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'x-office-version': digest(file).toString('hex') });
          res.end(file);
          return;
        }
        if (method === Method.post) {
          const revision = path.searchParams.get('revision');
          if (revision === null) return reply(400);
          const file = officeBytes(name, await bytes(req, transferLimit));
          if (revision && digest(agent.files.download(name)).toString('hex') !== revision) return reply(409);
          agent.files.saveOffice(name, file, !revision);
          return reply(200, { revision: digest(file).toString('hex') });
        }
        return reply(405);
      }
      if (agent && path.pathname === Route.folder) {
        const name = path.searchParams.get('name') ?? '';
        if (method === Method.get) return reply(200, path.searchParams.has('recursive')
          ? agent.files.inventory(name) : agent.files.entries(name, path.searchParams.has('metadata')));
        if (method === Method.post) {
          agent.files.mkdir(name);
          return reply(201);
        }
      }
      if (agent && url === Route.rename && method === Method.post) {
        const input = await body(req);
        return reply(200, { filePath: agent.files.rename(input?.filePath, input?.name) });
      }
      if (agent && path.pathname === Route.transfer) {
        const name = path.searchParams.get('name');
        if (method === Method.post) return reply(201, { name: agent.files.upload(name, await bytes(req, transferLimit)) });
        if (method === Method.get) {
          const file = agent.files.download(name);
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment' });
          res.end(file);
          return;
        }
      }
      if (agent && url === Route.files && method === Method.get) return reply(200, agent.files.list());
      if (agent && url.startsWith(Route.files + '?name=') && method === Method.get) {
        const content = agent.files.read(path.searchParams.get('name'));
        return reply(200, { content, revision: digest(content).toString('hex') });
      }
      if (agent && url === Route.files && (method === Method.post || method === Method.delete)) {
        const data = await body(req);
        if (method === Method.post && data?.revision !== undefined) {
          if (data.revision === null) {
            if (typeof data.content !== 'string' || Buffer.byteLength(data.content) > 512000) throw new RangeError();
            agent.files.create(data.name, data.content);
          } else {
            if (typeof data.revision !== 'string' || digest(agent.files.read(data.name)).toString('hex') !== data.revision) {
              return reply(409);
            }
            agent.files.write(data.name, data.content);
          }
          return reply(200, { revision: digest(data.content).toString('hex') });
        }
        if (method === Method.post) agent.files.write(data?.name, data?.content);
        else agent.files.remove(data?.name);
        return reply(204);
      }
      if (agent && path.pathname === Route.taskHistory && method === Method.get) return reply(200, tasks.history(path.searchParams));
      if (agent && url === Route.tasks) {
        if (method === Method.get) return reply(200, tasks.list());
        if (method === Method.post) {
          const data = await body(req);
          if (typeof data?.id === 'string') return reply(200, { id: tasks.edit(data) });
          return reply(201, { id: tasks.add(data?.prompt, data?.schedule, data?.zone, data?.expectedFile,
            data?.readOnly, data?.limits, data?.name, data?.at, data?.enabled) });
        }
        if (method === Method.delete) {
          const data = await body(req);
          return reply(typeof data?.id === 'string' && tasks.remove(data.id) ? 204 : 409);
        }
      }
      if (method === Method.get && url === Route.models) {
        return reply(200, { object: 'list', data: [{ id: config.model, object: 'model' }] });
      }
      if (method === Method.get && path.pathname === Route.sessions) return reply(200, history.list(path.searchParams));
      if (method === Method.post && path.pathname === Route.sessions && path.searchParams.has('renderer')) {
        return reply(200, history.list(path.searchParams, (await body(req))?.ids));
      }
      const id = /^\/api\/sessions\/([a-f0-9-]{36})$/.exec(path.pathname)?.[1];
      if (id && method === Method.post) {
        const info = history.update(id, await body(req));
        return info ? reply(200, info) : reply(404);
      }
      if (id && method === Method.get) {
        if (path.searchParams.has('renderer')) {
          const info = history.display(id);
          if (!info) return reply(404);
          if (path.searchParams.has('rail')) return reply(200, { items: history.rail(id, Number(info.updatedAt)) });
          if (path.searchParams.has('offset')) return reply(200, { ...info, ...history.window(id, path.searchParams) });
          return reply(200, { ...info, ...history.page(id, path.searchParams.get('before')) });
        }
        if (!path.searchParams.has('page') && !path.searchParams.has('before')) {
          return reply(200, history.page(id, null, -1).messages);
        }
        return reply(200, history.page(id, path.searchParams.get('before')));
      }
      if (id && method === Method.delete) {
        if (active.has(id) || runs.blocked(id)) return reply(409);
        const remote = native(id);
        if (remote && !agent) return reply(503);
        active.add(id);
        lock = id;
        if (remote) await agent!.remove(String(remote));
        runs.erase(id);
        return reply(204);
      }
      const gateway = url === Route.completions;
      if (method !== Method.post || (!gateway && url !== Route.chat)) return reply(404);
      if (busy >= 8) return reply(429);
      busy++;
      counted = true;
      const input = await body(req);
      if (!input || typeof input !== 'object' || Array.isArray(input)) return reply(400);
      let payload;
      if (gateway) {
        if (!Array.isArray(input.messages) || input.model !== config.model) return reply(400);
        payload = input;
      } else {
        if (typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 16000 ||
            (input.id !== undefined && typeof input.id !== 'string')) return reply(400);
        const session = input.id ?? randomUUID();
        if (active.has(session)) return reply(409);
        const { messages, skipped } = history.page(session, null);
        if (input.id !== undefined && !messages.length) return reply(404);
        // The renderer numbers messages from the start of the complete transcript, including older pages.
        res.setHeader('X-Lobster-Message-Offset', skipped * 2 + messages.length);
        const team = input.team ?? [];
        if (!validTeam(team)) return reply(400);
        const branch = db.prepare('SELECT 1 FROM session_branches WHERE session=?').get(session);
        if (agent && (!input.id || native(session) || branch || team.length)) {
          const run = atomic(db, () => runs.claim({ session: input.id, key, prompt: input.prompt, team }));
          runs.launch(run);
          await follow(run.id, res, signal);
          return;
        }
        if (team.length) return reply(409);
        lock = session;
        active.add(session);
        if (native(session)) return reply(503);
        messages.push({ role: Role.user, content: input.prompt });
        payload = { model: config.model, messages, stream: true };
      }
      release = await runs.quota.acquire(ModelRole.gateway, signal);
      const target = config.gateway ?? config;
      const upstream = await fetch(target.endpoint, {
        method: Method.post, signal, redirect: 'error',
        headers: { Authorization: 'Bearer ' + target.key, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!upstream.ok || !upstream.body) {
        await upstream.body?.cancel();
        return reply(config.gateway && [400, 402, 429].includes(upstream.status) ? upstream.status : 502);
      }
      if (gateway) {
        res.setHeader('Content-Type', input.stream ? 'text/event-stream' : 'application/json');
        await pipeline(upstream.body, res, { signal });
        return;
      }
      res.setHeader('Content-Type', 'application/x-ndjson');
      res.setHeader('X-Lobster-Session', lock!);
      res.flushHeaders();
      let answer = '';
      for await (const text of deltas(upstream)) {
        answer += text;
        if (answer.length > 128000) throw new Error();
        await send(res, { text }, signal);
      }
      signal.throwIfAborted();
      if (!answer || !lock) throw new Error();
      db.prepare('INSERT INTO turns(session,prompt,answer) VALUES(?,?,?)').run(lock, input.prompt, answer);
      await send(res, { id: lock }, signal);
      res.end();
    } catch (error) {
      if (res.destroyed) return;
      if (error instanceof Conflict || (error as NodeJS.ErrnoException)?.code === 'EEXIST') return reply(409);
      if (res.headersSent) res.end('{"error":true}\n');
      else reply(error instanceof SyntaxError ? 400 : error instanceof RangeError ? 413 : 502);
    } finally {
      release?.();
      if (lock) active.delete(lock);
      if (counted) busy--;
    }
  });
  server.on('close', async () => {
    clearInterval(timer);
    clearInterval(maintenance);
    runs.approvals.cancel();
    await runs.drain();
    db.close();
    await agent?.close();
  });
  return server;
}
