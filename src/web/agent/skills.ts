import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

import Database from 'better-sqlite3';

import { resolveAllowedSkillIdsForTurn } from '../../main/libs/dsh/dshAgentSync';
import { mergeReports, scanMultipleSkillDirs } from '../../main/libs/skillSecurity/skillSecurityScanner';
import type { SecurityReportAction, SkillSecurityReport } from '../../main/libs/skillSecurity/skillSecurityTypes';
import { RETIRED_BUNDLED_SKILL_IDS } from '../../main/skills/retiredBundledSkills';
import { loadSkillFrontmatterYaml } from '../../main/skills/skillFrontmatter';
import { resolveSkillInstallTarget } from '../../main/skills/skillInstallTarget';
import { buildSkillRoutingPrompt, performSkillUpgrade } from '../../main/skills/skillOperations';
import type { MarketplaceKit } from '../../renderer/types/kit';
import type { Skill } from '../../renderer/types/skill';
import { SkillAction, SkillArchive, SkillError, SkillReview } from '../../shared/localWeb/skillConstants';
import { isCliConnectorId } from '../../shared/mcp/cliConnector';
import { CoreSkillId, SkillLoadIssue } from '../../shared/skills/constants';
import { safeDirectory, safeFilePath, validName } from '../workspaces/paths';
import { WebEmail } from './email';
import { WebKits } from './kits';
import { cleanStaging, localSkillArchive, type StagedSkills, stageSkills } from './skillArchive';
import { loadMarketplace, skillSource } from './skillMarketplace';
import type { SessionStore } from './store';

type Defaults = { enabled?: boolean; alwaysEnabled?: boolean; order?: number };
type Upgrade = Pick<Skill, 'id' | 'updatedAt'>;
type Bundle = StagedSkills & { kit?: MarketplaceKit };
type Pending = { bundle: Bundle; timer: NodeJS.Timeout; upgrade?: Upgrade };
type Submission = { success: boolean; installedIds?: string[]; pendingInstallId?: string; auditReport?: SkillSecurityReport };
type State = { id: string; enabled: number; connected: number };
const REVIEW_TTL = 5 * 60_000;
const MAX_MARKDOWN = 1024 * 1024;
const Method = { List: 'GET', Change: 'POST' } as const;
const fail = (error: string, status = 400) => Response.json({ error }, { status });
const truthy = (value: unknown) => /^(1|true|yes|on)$/i.test(String(value));

function readSkill(root: string, id: string, defaults?: Defaults): Skill | undefined {
  try {
    const skillPath = safeFilePath(root, id + '/' + SkillArchive.File);
    const stat = statSync(skillPath);
    if (stat.size > MAX_MARKDOWN) return;
    const raw = readFileSync(skillPath, 'utf8').replace(/^\uFEFF/, '');
    const block = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
    const prompt = raw.slice(block?.[0].length ?? 0).trim();
    let meta: Record<string, unknown> = {};
    let loadIssue: SkillLoadIssue | undefined;
    try {
      const fields = block && loadSkillFrontmatterYaml(block[1]);
      if (fields && typeof fields === 'object' && !Array.isArray(fields)) meta = fields as Record<string, unknown>;
      if (!String(meta.description ?? '').trim()) loadIssue = SkillLoadIssue.MissingDescription;
    } catch { loadIssue = SkillLoadIssue.InvalidFrontmatter; }
    const metadata = meta.metadata as { version?: unknown } | undefined;
    const version = meta.version ?? metadata?.version;
    const name = String(meta.name ?? '').trim() || id;
    return {
      id, skillPath, prompt, name, updatedAt: stat.mtimeMs, loadIssue,
      description: String(meta.description ?? '').trim() || prompt.split(/\r?\n/)[0].replace(/^#+\s*/, '') || name,
      isBuiltIn: !!defaults, isOfficial: !!defaults && (truthy(meta.official) || truthy(meta.isOfficial)),
      enabled: defaults?.enabled ?? true, canDisable: !defaults?.alwaysEnabled,
      modelInvocable: !truthy(meta['disable-model-invocation']),
      userInvocable: !/^(0|false|no|off)$/i.test(String(meta['user-invocable'])),
      version: typeof version === 'number' || typeof version === 'string' ? String(version) : undefined,
    };
  } catch {
    // A removed or inaccessible directory must not prevent other skills from loading.
    return;
  }
}

/** Match desktop's read-only bundle and shared custom skills. Agent allowlists are applied at turn creation. */
export class SkillCatalog {
  readonly email: WebEmail;
  readonly kits: WebKits;
  readonly directory = join(process.cwd(), 'SKILLs');
  readonly userDirectory: string;
  readonly bundledIds: string[];
  private readonly bundled: Skill[] = [];
  private readonly defaults: Record<string, Defaults>;
  private readonly reserved: Set<string>;
  private readonly db: Database.Database;
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly store: SessionStore) {
    this.email = new WebEmail(store.options.sharedDataDir ?? store.options.dataDir);
    const root = store.options.skillsDir ?? join(store.options.dataDir, 'home', 'skills');
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.userDirectory = safeDirectory(root);
    this.defaults = JSON.parse(readFileSync(join(this.directory, 'skills.config.json'), 'utf8')).defaults;
    this.bundledIds = Object.keys(this.defaults).filter(id => !RETIRED_BUNDLED_SKILL_IDS.has(id));
    this.reserved = new Set([...this.bundledIds, ...RETIRED_BUNDLED_SKILL_IDS]);
    for (const id of this.bundledIds) {
      const skill = readSkill(this.directory, id, this.defaults[id]);
      if (skill) this.bundled.push(skill);
    }
    this.db = new Database(join(this.userDirectory, '.skills.sqlite'));
    this.db.exec('CREATE TABLE IF NOT EXISTS skills(id TEXT PRIMARY KEY, enabled INTEGER NOT NULL, connected INTEGER NOT NULL)');
    this.kits = new WebKits(this.db, this.userDirectory, this.reserved);
  }

  list(): Skill[] {
    const skills = [...this.bundled];
    for (const entry of readdirSync(this.userDirectory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !validName(entry.name) || this.reserved.has(entry.name.toLowerCase())) continue;
      const skill = readSkill(this.userDirectory, entry.name);
      if (skill) skills.push(skill);
    }
    const rows = this.db.prepare('SELECT id,enabled,connected FROM skills').all() as State[];
    const settings = new Map(rows.map(row => [row.id, row]));
    const order = (id: string) => this.defaults[id]?.order ?? 999;
    return skills.map(skill => {
      const state = settings.get(skill.id);
      const enabled = !skill.canDisable || (state ? Boolean(state.enabled) : skill.enabled);
      return { ...skill, enabled, ...(isCliConnectorId(skill.id) && { connectorInstalled: enabled || !!state?.connected }) };
    }).sort((a, b) => order(a.id) - order(b.id) || a.name.localeCompare(b.name));
  }

  set(id: unknown, enabled: unknown, disconnect = false): boolean {
    const skill = this.list().find(item => item.id === id);
    if (!skill || typeof enabled !== 'boolean' || (!skill.canDisable && !enabled)) return false;
    this.saveState(skill.id, enabled, enabled || (!disconnect && !!skill.connectorInstalled));
    return true;
  }

  private saveState(id: string, enabled: boolean, connected = false) {
    this.db.prepare('INSERT OR REPLACE INTO skills(id,enabled,connected) VALUES(?,?,?)').run(id, Number(enabled), Number(connected));
  }

  getSkillsRoot() { return this.userDirectory; }

  async downloadSkill(source: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    return this.review(stageSkills(this.userDirectory, localSkillArchive(source)), signal);
  }

  private upgrade(bundle: StagedSkills, target: Upgrade, enabled: boolean) {
    const current = this.list().find(item => item.id === target.id);
    if (!current || current.isBuiltIn || current.updatedAt !== target.updatedAt) throw new Error(SkillError.Expired);
    const directory = safeDirectory(this.userDirectory, current.id);
    const root = bundle.roots.find(item => basename(item) === current.id) ?? bundle.roots[0];
    if (!readSkill(join(root, '..'), basename(root))) throw new Error(SkillError.Invalid);
    if (lstatSync(directory + '.upgrading', { throwIfNoEntry: false })) throw new Error(SkillError.Invalid);
    for (const file of ['.env', 'accounts.json', '_meta.json']) {
      const info = lstatSync(join(directory, file), { throwIfNoEntry: false });
      if (info && (!info.isFile() || info.nlink !== 1)) throw new Error(SkillError.Invalid);
    }
    performSkillUpgrade(root, directory);
    if (!enabled) this.saveState(current.id, false, current.connectorInstalled);
    return [current.id];
  }

  private install(bundle: Bundle, enabled: boolean, upgrade?: Upgrade): string[] {
    const moved: string[] = [];
    try {
      if (upgrade) return this.upgrade(bundle, upgrade, enabled);
      this.db.transaction(() => {
        for (const root of bundle.roots) {
          const source = basename(root);
          const skill = readSkill(join(root, '..'), source);
          if (!skill) throw new Error(SkillError.Invalid);
          const display = source === 'package' ? skill.name : source;
          const id = display.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 128) || 'skill';
          const { targetDir } = resolveSkillInstallTarget(this.userDirectory, id, this.reserved);
          renameSync(root, targetDir);
          moved.push(targetDir);
          this.saveState(basename(targetDir), enabled);
        }
        if (bundle.kit) this.kits.record(bundle.kit, bundle.roots, moved.map(folder => basename(folder)));
      })();
      return moved.map(folder => basename(folder));
    } catch (error) {
      for (const dir of moved) rmSync(dir, { recursive: true, force: true });
      throw error;
    } finally { cleanStaging(bundle); }
  }

  private async review(bundle: Bundle, signal?: AbortSignal, upgrade?: Upgrade): Promise<Submission> {
    try {
      const auditReport = mergeReports(await scanMultipleSkillDirs(bundle.roots));
      signal?.throwIfAborted();
      if (!auditReport || !this.db.open) throw new Error(SkillError.Invalid);
      if (auditReport.riskLevel === 'safe' && !bundle.alwaysReview) {
        return { success: true, installedIds: this.install(bundle, true, upgrade) };
      }
      const pendingInstallId = randomUUID();
      const timer = setTimeout(() => {
        this.pending.delete(pendingInstallId);
        cleanStaging(bundle);
      }, REVIEW_TTL);
      timer.unref();
      this.pending.set(pendingInstallId, { bundle, timer, upgrade });
      return { success: true, auditReport, pendingInstallId };
    } catch (error) {
      cleanStaging(bundle);
      throw error;
    }
  }

  confirmPendingInstall(pendingId: string, review: SecurityReportAction) {
    const item = this.pending.get(pendingId);
    if (!item || !Object.values(SkillReview).includes(review)) throw new Error(SkillError.Expired);
    clearTimeout(item.timer);
    this.pending.delete(pendingId);
    if (review === SkillReview.Cancel) {
      cleanStaging(item.bundle);
      return { success: true };
    }
    return { success: true, installedIds: this.install(item.bundle, review === SkillReview.Install, item.upgrade) };
  }

  private async submit(bundle: Bundle, signal: AbortSignal, upgrade?: Upgrade) {
    const result = await this.review(bundle, signal, upgrade);
    return result.auditReport ? Response.json(result) : this.result(result.installedIds);
  }

  private routingPrompt() {
    const { getAgent, agent, agentId } = this.store.options;
    const skills = this.list().filter(skill => skill.enabled && skill.modelInvocable !== false &&
      (skill.id !== CoreSkillId.Email || this.email.enabled()));
    const allowed = resolveAllowedSkillIdsForTurn({
      agentId, agentSkillIds: (getAgent?.() ?? agent)?.skillIds, optionSkillIds: skills.map(skill => skill.id),
    });
    return buildSkillRoutingPrompt(allowed ? skills.filter(skill => allowed.includes(skill.id)) : skills);
  }

  private result(skillIds?: string[]) {
    return Response.json({ skills: this.list(), path: this.userDirectory, skillIds });
  }

  async handle(request: Request): Promise<Response> {
    try {
      if (request.method === Method.List) return this.result();
      if (request.method !== Method.Change) return fail(SkillError.Invalid, 405);
      if (request.headers.get('content-type') === SkillArchive.Mime) {
        const bytes = new Uint8Array(await request.arrayBuffer());
        return await this.submit(stageSkills(this.userDirectory, { bytes }), request.signal);
      }
      const data = await request.json();
      switch (data.action ?? SkillAction.SetEnabled) {
        case SkillAction.KitList:
          return Response.json({ success: true, installed: this.kits.installed() });
        case SkillAction.KitStore:
          return Response.json(await this.kits.store(data.load === true, request.signal));
        case SkillAction.KitInstall: {
          const { kit, archive } = await this.kits.bundle(data.id, request.signal);
          return await this.submit({ ...stageSkills(this.userDirectory, archive), kit }, request.signal);
        }
        case SkillAction.KitUninstall:
          this.kits.uninstall(data.id);
          break;
        case SkillAction.EmailRead:
        case SkillAction.EmailWrite:
        case SkillAction.EmailTest:
          return await this.email.handle(data, request.signal);
        case SkillAction.Routing: return Response.json({ prompt: this.routingPrompt() });
        case SkillAction.Marketplace: return Response.json({ data: await loadMarketplace(request.signal) });
        case SkillAction.SetEnabled:
          if (!this.set(data.id, data.enabled, data.disconnectConnector === true)) return fail(SkillError.Invalid);
          break;
        case SkillAction.Delete: {
          const skill = this.list().find(item => item.id === data.id);
          if (!skill || skill.isBuiltIn || this.kits.owns(skill.id)) return fail(SkillError.Invalid);
          rmSync(safeDirectory(this.userDirectory, skill.id), { recursive: true });
          this.db.prepare('DELETE FROM skills WHERE id=?').run(skill.id);
          break;
        }
        case SkillAction.Upgrade:
        case SkillAction.Import: {
          if (typeof data.source !== 'string') return fail(SkillError.Source);
          const upgrade = data.action === SkillAction.Upgrade ? this.list().find(item => item.id === data.id) : undefined;
          if (data.action === SkillAction.Upgrade && (!upgrade || upgrade.isBuiltIn)) return fail(SkillError.Invalid);
          const archive = await skillSource(data.source, request.signal, upgrade?.id);
          return await this.submit(stageSkills(this.userDirectory, archive), request.signal, upgrade);
        }
        case SkillAction.Confirm: {
          return this.result(this.confirmPendingInstall(data.pendingId, data.review).installedIds);
        }
        default: return fail(SkillError.Invalid);
      }
      return this.result();
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      return fail(Object.values<string>(SkillError).includes(code) ? code : SkillError.Invalid);
    }
  }

  close() {
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      cleanStaging(item.bundle);
    }
    this.pending.clear();
    if (this.db.open) this.db.close();
  }
}
