'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { join } = require('node:path');

const BUILD_INFO = 'runtime-build-info.json';
const WEB_BUILD_VERSION = 2;
const required = [
  'lib/bin.js',
  'node_modules/@deepseek-ai/dsh-base/package.json',
  'node_modules/@deepseek-ai/dsh-web-app/package.json',
  'node_modules/@deepseek-ai/dsh-web-frontend/dist/index.html',
];

function read(path) {
  try { return JSON.parse(fs.readFileSync(path, 'utf8')); } catch { return null; }
}

function runtimeLayout(root) {
  const dsh = read(join(root, 'package.json'))?.dsh;
  if (!dsh?.version || !dsh.npm) throw new Error('Missing DSH version in package.json');
  const base = join(root, 'vendor', 'dsh-runtime');
  const current = join(base, 'current');
  const web = join(base, 'web-' + process.platform + '-' + process.arch);
  const patches = join(root, 'scripts', 'dsh-patches', dsh.version);
  const files = fs.existsSync(patches) ? fs.readdirSync(patches).filter(name => name.endsWith('.cjs')).sort() : [];
  // Keep the sorted name + file bytes contract of scripts/build-dsh-runtime.cjs.
  const hash = createHash('sha256');
  for (const name of files) hash.update(name).update(fs.readFileSync(join(patches, name)));
  const meta = {
    platform: process.platform, arch: process.arch, npmPackage: dsh.npm, dshVersion: dsh.version,
    patchHash: files.length ? hash.digest('hex') : 'none',
  };

  function hasCore(dir) {
    const pkg = read(join(dir, 'package.json'));
    return pkg?.version === dsh.version && pkg.name === dsh.npm
      && required.every(file => fs.existsSync(join(dir, file)))
      && (dsh.version !== '0.2.2-rc.5' || read(join(dir, 'node_modules/zod/package.json'))?.version === '4.6.6');
  }

  function ready(dir, isWeb) {
    const info = read(join(dir, BUILD_INFO));
    return !!info && Object.entries(meta).every(([key, value]) => info[key] === value)
      && (isWeb ? info.webBuildVersion === WEB_BUILD_VERSION
        : read(join(dir, 'package-manager/pnpm/package.json'))?.version === dsh.pnpm)
      && hasCore(dir);
  }

  return {
    base, current, web, dsh, hasCore, ready,
    metadata: { ...meta, webBuildVersion: WEB_BUILD_VERSION }, infoFile: BUILD_INFO,
    patchFiles: files.map(name => join(patches, name)),
    selected: ready(current, false) ? current : ready(web, true) ? web : null,
  };
}

module.exports = { runtimeLayout };
