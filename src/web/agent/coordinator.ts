import type {
  DshBridgeApprovalEvaluator, DshBridgeSubagentBindingHandler, DshBridgeToolExecuteRequest, DshBridgeToolHandler, DshHostManager,
} from '../../main/libs/dsh/dshHostManager';
import { DshHostPhase } from '../../shared/dshEngine/hostConstants';
import { DshSessionChanges, DshViewTickets } from './ecosystem';
import { WebExternalSessions } from './externalSessions';
import type { Active } from './harness';
import type { SessionStore } from './store';

interface Participant {
  store: SessionStore;
  active: Map<string, Active>;
  tools: Map<string, DshBridgeToolHandler>;
  approve?: DshBridgeApprovalEvaluator | null;
  fallback?: DshBridgeToolHandler | null;
  bind?: DshBridgeSubagentBindingHandler | null;
  owns: (id: string) => boolean;
}

const unbound = () => new Error('No active Cowork session owns this request');

/** Desktop has a single DSH process. Keep its process-wide tool registry
 * independent from the per-session callbacks, including during concurrent sync. */
export class WebCoordinator {
  private readonly participants = new Set<Participant>();
  readonly tickets = new DshViewTickets();
  readonly changes = new DshSessionChanges();
  readonly external = new WebExternalSessions((agentId, id) => {
    const first = this.participants.values().next().value;
    if (first) this.changes.publish(first.store, agentId, id);
  });
  viewEnabled = false;
  private readonly installed = new Map<string, () => void>();
  private host?: DshHostManager;
  private browser?: { close(): Promise<void> | void };
  private syncing = Promise.resolve();

  constructor(private readonly openAgent?: (agentId: string) => void) {}

  getBrowser<T extends { close(): Promise<void> | void }>(create: () => T): T {
    this.browser ??= create();
    return this.browser as T;
  }

  *turns() {
    for (const p of this.participants) yield* p.active.values();
  }

  synchronize(run: () => Promise<void>) {
    const ready = this.syncing.then(run);
    this.syncing = ready.catch(() => {});
    return ready;
  }

  private owner(id?: string) {
    if (id) for (const p of this.participants) if (p.active.has(id)) return p;
  }

  // Native DSH sessions may have no Cowork id in the bridge payload. Resolve
  // their registered binding and never trust an Agent or cwd supplied by a tool.
  private nativeOwner(req: Pick<DshBridgeToolExecuteRequest, 'sessionId' | 'remoteRequestId' | 'coworkSessionId'>) {
    if (!this.viewEnabled || req.remoteRequestId) return;
    const bound = this.external.lookup(req.sessionId);
    if (!bound || (req.coworkSessionId && bound.id !== req.coworkSessionId) || !this.external.isFollowing(bound.id)) return;
    const find = () => [...this.participants].find(p => p.store.options.agentId === bound.agentId && p.owns(bound.id));
    let participant = find();
    if (!participant) {
      this.openAgent?.(bound.agentId);
      participant = find();
    }
    if (participant) return { participant, bound };
  }

  private execute(req: DshBridgeToolExecuteRequest, name?: string) {
    let participant = this.owner(req.coworkSessionId);
    if (!participant) {
      const match = this.nativeOwner(req);
      if (!match) throw unbound();
      participant = match.participant;
      req = { ...req, coworkSessionId: match.bound.id, agentId: match.bound.agentId, workspaceDir: match.bound.cwd };
    }
    const handler = name ? participant.tools.get(name) : participant.fallback;
    if (!handler) throw unbound();
    return handler(req);
  }

  open(create: () => DshHostManager, active: Map<string, Active>, store: SessionStore) {
    const part: Participant = { active, store, owns: id => !!store.row(id), tools: new Map() };
    this.participants.add(part);
    if (!this.host) {
      const shared = this.host = create();
      void shared.setPermissionPreset(store.defaultPreset).catch(() => console.warn('[WebAgent] Preset sync failed'));
      shared.on('phaseChange', phase => {
        if (phase === DshHostPhase.Ready) this.external.attach();
      });
      shared.setApprovalEvaluator(req => {
        const owner = this.owner(req.coworkSessionId);
        if (owner) return owner.approve?.(req) ?? { kind: 'deny' };
        // Native turns are driven by the DSH tab. Keep its approval UI and
        // apply the same policy, without borrowing a local or remote turn.
        const match = this.nativeOwner(req);
        if (!match?.participant.approve) return { kind: 'deny' };
        const { bound } = match;
        return match.participant.approve({ ...req, agentId: bound.agentId, coworkSessionId: bound.id,
          permissionPreset: bound.permissionPreset });
      });
      shared.setFallbackBridgeToolHandler(req => this.execute(req));
      shared.setSubagentBindingHandler(record => {
        // Deletions are idempotent against the common subagent binding table.
        const target = record.action === 'delete' ? this.participants.values().next().value
          : [...this.participants].find(p => p.owns(record.rootCoworkSessionId));
        if (!target?.bind) throw unbound();
        return target.bind(record);
      });
      shared.on('error', () => console.error('[WebAgent] DSH host error'));
      shared.setMaxListeners(0);
    }
    const host = this.host;
    const bridge = {
      registerBridgeToolHandler: (name: string, handler: DshBridgeToolHandler) => {
        part.tools.set(name, handler);
        if (!this.installed.has(name)) {
          this.installed.set(name, host.registerBridgeToolHandler(name, req => this.execute(req, name)));
        }
        return () => { part.tools.delete(name); };
      },
      setSubagentBindingHandler: (handler: DshBridgeSubagentBindingHandler | null) => { part.bind = handler; },
      setApprovalEvaluator: (handler: DshBridgeApprovalEvaluator | null) => { part.approve = handler; },
      setFallbackBridgeToolHandler: (handler: DshBridgeToolHandler | null) => { part.fallback = handler; },
      syncHostTools: host.syncHostTools.bind(host),
    };
    return {
      host, bridge,
      release: async () => {
        if (!this.participants.delete(part) || this.participants.size) return;
        await this.syncing;
        if (this.participants.size) return;
        for (const release of this.installed.values()) release();
        this.installed.clear();
        this.tickets.clear();
        this.viewEnabled = false;
        this.host = undefined;
        const browser = this.browser;
        this.browser = undefined;
        await Promise.allSettled([host.stop(), browser?.close()]);
      },
    };
  }
}
