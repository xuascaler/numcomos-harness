import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

import { zipSync } from 'fflate';
import { Parser } from 'tar';

import { deriveNpmPackageBaseName, isNpmPackageSpec, parseClawhubUrl } from '../../main/skills/skillPackageSources';
import { ignoredSkillPath, SkillArchive, SkillError } from '../../shared/localWeb/skillConstants';
import { validPath } from '../workspaces/paths';
import type { Archive } from './skillArchive';

const REGISTRY = 'https://registry.npmjs.org';
const { Limits } = SkillArchive;
type Download = (url: string, limit: number, signal: AbortSignal) => Promise<Buffer>;

// npm tarballs are untrusted input. Parse only regular files in memory, then
// feed the same bounded ZIP staging and desktop scanner used by the file picker.
async function npmArchive(compressed: Buffer) {
  const bytes = gunzipSync(compressed, { maxOutputLength: Limits.maxExpandedBytes });
  if (bytes.subarray(257, 262).toString() !== 'ustar') throw new Error(SkillError.Invalid);
  const files: Record<string, Uint8Array> = Object.create(null);
  let count = 0;
  await new Promise<void>((done, reject) => {
    const parser = new Parser({
      strict: true, gzip: false, brotli: false, zstd: false,
      onReadEntry(entry) {
        const name = entry.path.replace(/^package\//, '');
        if (++count > Limits.maxParts || entry.size > Limits.maxPartBytes) throw new Error(SkillError.TooLarge);
        if (entry.type === 'Directory') { entry.resume(); return; }
        if (entry.type !== 'File' || entry.linkpath || !entry.path.startsWith('package/')) throw new Error(SkillError.Invalid);
        if (ignoredSkillPath(name)) { entry.resume(); return; }
        if (!validPath(name) || Object.hasOwn(files, name)) throw new Error(SkillError.Invalid);
        const chunks: Buffer[] = [];
        entry.on('data', chunk => chunks.push(chunk));
        entry.on('end', () => { files[name] = Buffer.concat(chunks); });
        entry.resume();
      },
    });
    parser.once('error', reject);
    parser.once('end', done);
    parser.end(bytes);
  });
  const zip = zipSync(files, { level: 1 });
  if (zip.length > Limits.maxFileBytes) throw new Error(SkillError.TooLarge);
  return zip;
}

/** Public registry access only. Never spawn npx or execute package lifecycle scripts. */
export async function publicSkillPackage(source: string, signal: AbortSignal, download: Download): Promise<Archive | undefined> {
  const claw = parseClawhubUrl(source);
  if (claw) {
    const url = new URL(source);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || !/^[\w-][\w.-]{0,127}$/.test(claw.name)) {
      throw new Error(SkillError.Source);
    }
    const bytes = await download('https://clawhub.ai/api/v1/download?slug=' + encodeURIComponent(claw.name), Limits.maxFileBytes, signal);
    return { bytes, packageName: claw.name };
  }
  if (!isNpmPackageSpec(source) || /\.(zip|tgz)$/i.test(source)) return;
  const parts = /^((?:@[\w-]+\/)?[\w][\w.-]*)(?:@([\w][\w.-]*))?$/.exec(source);
  if (!parts || source.length > 255) throw new Error(SkillError.Source);
  const [, name, version = 'latest'] = parts;
  const route = REGISTRY + '/' + encodeURIComponent(name) + '/' + version;
  const metadata = JSON.parse((await download(route, 2 * 1024 * 1024, signal)).toString('utf8'));
  const url = URL.parse(metadata?.dist?.tarball);
  const integrity = metadata?.dist?.integrity;
  if (metadata?.name !== name || !url || url.origin !== REGISTRY || url.username || url.password ||
      !url.pathname.endsWith('.tgz') || typeof integrity !== 'string' || !integrity.startsWith('sha512-')) {
    throw new Error(SkillError.Invalid);
  }
  const compressed = await download(url.href, Limits.maxFileBytes, signal);
  if ('sha512-' + createHash('sha512').update(compressed).digest('base64') !== integrity) throw new Error(SkillError.Invalid);
  signal.throwIfAborted();
  return { bytes: await npmArchive(compressed), packageName: deriveNpmPackageBaseName(name) };
}
