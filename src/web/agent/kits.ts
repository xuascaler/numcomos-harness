import { lstatSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';

import type Database from 'better-sqlite3';

import { normalizeCapabilityList, normalizeKitSkillMetadataList } from '../../main/ipcHandlers/kits/metadata';
import type { MarketplaceKit } from '../../renderer/types/kit';
import { ComputerUseKitId } from '../../shared/computerUse/constants';
import { resolveSelectedKitCapabilities } from '../../shared/kit/capabilities';
import {
  buildKitReferenceUri, type InstalledKitRecord, KitReferenceKind, KitReferenceSource,
  type KitSkillMetadata, PUBLIC_KIT_STORE_URL,
} from '../../shared/kit/constants';
import { SkillError } from '../../shared/localWeb/skillConstants';
import { SkinPackKitId } from '../../shared/skin/kit';
import { safeDirectory, validName } from '../workspaces/paths';
import { catalogArchive, readCatalog } from './skillMarketplace';

const source = () => process.env.LOBSTER_WEB_KIT_CATALOG?.trim() || PUBLIC_KIT_STORE_URL;
let cache: { source: string; kits: MarketplaceKit[] } | undefined;
type Row = { id: string; record: string; kit: string };

function supported(kit: MarketplaceKit) {
  return typeof kit?.id === 'string' && validName(kit.id) && !(kit.id in Object.prototype) &&
    kit.id !== ComputerUseKitId.BuiltIn && kit.id !== SkinPackKitId.BuiltIn &&
    typeof kit.skills?.bundle === 'string' && Array.isArray(kit.skills.list) && !!kit.name;
}

export class WebKits {
  constructor(private readonly db: Database.Database, private readonly root: string, private readonly reserved: Set<string>) {
    db.exec('CREATE TABLE IF NOT EXISTS kits(id TEXT PRIMARY KEY, record TEXT NOT NULL, kit TEXT NOT NULL)');
  }

  private rows() { return this.db.prepare('SELECT * FROM kits').all() as Row[]; }

  installed(): Record<string, InstalledKitRecord> {
    return Object.fromEntries(this.rows().map(row => [row.id, JSON.parse(row.record)]));
  }

  owns(id: string) {
    return Object.values(this.installed()).some(item => item.skills?.skillIds.includes(id));
  }

  context(value: unknown, references: unknown) {
    if (!Array.isArray(value) || !value.length || value.length > 128) return;
    const installed = this.installed();
    const kitIds = [...new Set(value.filter((id): id is string => typeof id === 'string' && Object.hasOwn(installed, id)))];
    if (!kitIds.length) return;
    const kitReferences = kitIds.map(id => {
      const name = Array.isArray(references) ? references.find(item => item?.id === id)?.name : undefined;
      return {
        kind: KitReferenceKind.Kit, id, uri: buildKitReferenceUri(id), source: KitReferenceSource.LobsterAiKits,
        ...(typeof name === 'string' ? { name: name.slice(0, 200) } : {}),
      };
    });
    return { kitIds, kitReferences, resolvedKitCapabilities: resolveSelectedKitCapabilities(kitIds, installed) };
  }

  async store(load: boolean, signal: AbortSignal) {
    const catalog = source();
    if (load) {
      const data = await readCatalog(catalog, signal);
      if (!Array.isArray(data?.kits)) throw new Error(SkillError.Invalid);
      cache = { source: catalog, kits: data.kits.filter(supported) };
    }
    // After restart the installed kits remain selectable offline.
    const entries = new Map<string, MarketplaceKit>(this.rows().map(row => [row.id, JSON.parse(row.kit)]));
    if (cache?.source === catalog) for (const kit of cache.kits) entries.set(kit.id, kit);
    return { success: true, data: JSON.stringify({ data: { value: { kits: [...entries.values()] } } }) };
  }

  async bundle(id: string, signal: AbortSignal) {
    const catalog = source();
    const kit = cache?.source === catalog && cache.kits.find(item => item.id === id);
    if (!kit || !kit.skills || this.installed()[id]) throw new Error(SkillError.Invalid);
    const digest = (kit.skills as { sha256?: string }).sha256;
    const archive = await catalogArchive(catalog, kit.skills.bundle, signal, digest);
    return { kit, archive };
  }

  record(kit: MarketplaceKit, roots: string[], skillIds: string[]) {
    const sourceMetadata = normalizeKitSkillMetadataList(kit.skills?.list);
    const metadata: Record<string, KitSkillMetadata> = Object.create(null);
    roots.forEach((root, index) => {
      const info = sourceMetadata.get(basename(root)) ?? sourceMetadata.get(skillIds[index]);
      if (info) metadata[skillIds[index]] = { ...info, id: skillIds[index] };
    });
    const record: InstalledKitRecord = {
      id: kit.id, version: kit.version ?? '0.0.0', installedAt: Date.now(), skills: { skillIds, metadata },
      mcpServers: normalizeCapabilityList(kit.mcpServers), connectors: normalizeCapabilityList(kit.connectors),
    };
    this.db.prepare('INSERT INTO kits VALUES(?,?,?)').run(kit.id, JSON.stringify(record), JSON.stringify(kit));
  }

  uninstall(id: string) {
    const record = this.installed()[id];
    if (!record?.skills) throw new Error(SkillError.Invalid);
    const trash = mkdtempSync(join(this.root, '.uninstall-'));
    const moved: string[] = [];
    try {
      this.db.transaction(() => {
        for (const skill of record.skills!.skillIds) {
          if (!validName(skill) || this.reserved.has(skill.toLowerCase())) throw new Error(SkillError.Invalid);
          if (lstatSync(join(this.root, skill), { throwIfNoEntry: false })) {
            renameSync(safeDirectory(this.root, skill), join(trash, skill));
            moved.push(skill);
          }
          this.db.prepare('DELETE FROM skills WHERE id=?').run(skill);
        }
        this.db.prepare('DELETE FROM kits WHERE id=?').run(id);
      })();
    } catch (error) {
      for (const skill of moved) renameSync(join(trash, skill), join(this.root, skill));
      rmSync(trash, { recursive: true, force: true });
      throw error;
    }
    rmSync(trash, { recursive: true, force: true });
  }
}
