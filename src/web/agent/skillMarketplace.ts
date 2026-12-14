import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { get } from 'node:https';
import path from 'node:path';

import { parseMarketplaceCatalogEntries, type TrustedMarketplaceEntry } from '../../main/skills/marketplaceTrust';
import { SkillArchive, SkillError } from '../../shared/localWeb/skillConstants';
import { PUBLIC_SKILL_STORE_URL } from '../../shared/skills/constants';
import { resolveTarget } from '../browse/network';
import { safeFilePath } from '../workspaces/paths';
import { githubSkillArchive } from './skillArchive';
import { publicSkillPackage } from './skillPackages';

const MAX_CATALOG_BYTES = 4 * 1024 * 1024;
const catalogSource = () => process.env.LOBSTER_WEB_SKILL_CATALOG?.trim() || PUBLIC_SKILL_STORE_URL;
let loaded: { source: string; entries: TrustedMarketplaceEntry[] } | undefined;

function localFile(file: string, max: number) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error(SkillError.Source);
  if (stat.size > max) throw new Error(SkillError.TooLarge);
  return readFileSync(file);
}

// Fetch only the configured directory and its listed packages. No redirects,
// session cookies, account tokens, proxy credentials or local network destinations.
async function download(raw: string, limit: number, signal: AbortSignal): Promise<Buffer> {
  const url = URL.parse(raw);
  if (url?.protocol !== 'https:') throw new Error(SkillError.Source);
  const address = await resolveTarget(url, () => true);
  return new Promise<Buffer>((resolve, reject) => {
    const request = get({
      hostname: address, port: url.port || 443, servername: url.hostname,
      path: url.pathname + url.search, headers: { Host: url.host }, agent: false,
      signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
    }, response => {
      if (response.statusCode !== 200) {
        response.destroy();
        reject(new Error(SkillError.Download));
        return;
      }
      let total = 0;
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > limit) {
          response.destroy();
          reject(new Error(SkillError.TooLarge));
        } else chunks.push(chunk);
      });
      response.once('end', () => resolve(Buffer.concat(chunks, total)));
      response.once('error', () => reject(new Error(SkillError.Download)));
    });
    request.once('error', () => reject(new Error(SkillError.Download)));
  });
}

export async function readCatalog(source: string, signal: AbortSignal) {
  const file = path.isAbsolute(source)
    ? localFile(source, MAX_CATALOG_BYTES) : await download(source, MAX_CATALOG_BYTES, signal);
  const parsed = JSON.parse(file.toString('utf8'));
  const raw = parsed?.data?.value ?? parsed;
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

export async function loadMarketplace(signal: AbortSignal) {
  const source = catalogSource();
  const value = await readCatalog(source, signal);
  if (!Array.isArray(value?.marketplace)) throw new Error(SkillError.Invalid);
  const data = JSON.stringify({ data: { value } });
  loaded = { source, entries: parseMarketplaceCatalogEntries(data) };
  return data;
}

export async function skillSource(source: string, signal: AbortSignal, upgrade?: string) {
  const catalog = catalogSource();
  const match = loaded?.source === catalog && loaded.entries.find(item => item.url === source && (!upgrade || item.id === upgrade));
  if (!match) return await publicSkillPackage(source.trim(), signal, download) ?? githubSkillArchive(source, signal);
  return catalogArchive(catalog, source, signal, match.sha256);
}

export async function catalogArchive(catalog: string, source: string, signal: AbortSignal, sha256?: string) {
  const limit = SkillArchive.Limits.maxFileBytes;
  const bytes = path.isAbsolute(catalog) && !URL.parse(source)
    ? localFile(safeFilePath(path.dirname(catalog), source), limit) : await download(source, limit, signal);
  if (sha256 && createHash('sha256').update(bytes).digest('hex') !== sha256.toLowerCase()) throw new Error(SkillError.Invalid);
  return { bytes };
}
