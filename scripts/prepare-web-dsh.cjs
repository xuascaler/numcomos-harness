'use strict';

// The web service has no plugin installer, PTY, speech service or native
// LibreOffice. Never modify the desktop install or its 'current' selection.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { runtimeLayout } = require('../src/web/agent/runtime.cjs');
const { resolveTarCommand } = require('./dsh-tar.cjs');

const root = path.resolve(__dirname, '..');
const layout = runtimeLayout(root);
const { dsh, base, web, metadata, infoFile } = layout;
const target = ({ darwin: 'mac', win32: 'win' })[process.platform] || process.platform;
const desktop = path.join(base, target + '-' + process.arch);
const force = process.env.DSH_FORCE_BUILD === '1';

function npm(cwd, ...args) {
  const registry = process.env.DSH_NPM_REGISTRY || dsh.registry;
  const env = { ...process.env, ...(registry ? { npm_config_registry: registry } : {}) };
  const cli = process.env.npm_execpath;
  const command = cli ? process.execPath : 'npm';
  execFileSync(command, [...(cli ? [cli] : []), ...args, '--prefer-offline', '--no-audit', '--no-fund'], {
    cwd, env, stdio: 'inherit', shell: !cli && process.platform === 'win32',
  });
}

// These optional prebuilds are also removed by the desktop builder in step 7.
// Omit just these entries before reification, preserving platform dependencies
// such as koffi, ripgrep and the JS wrappers that DSH imports at boot.
function heavy(name) {
  return name.startsWith('@deepseek-ai/libreoffice-kit-')
    || /^sherpa-onnx-(darwin|linux|win)-/.test(name);
}

function fetchCore(stage, dir) {
  console.log('[WebDSH] Resolving', dsh.npm, dsh.version);
  npm(stage, 'pack', dsh.npm + '@' + dsh.version, '--ignore-scripts', '--loglevel=error');
  const archive = fs.readdirSync(stage).find(name => name.endsWith('.tgz'));
  if (!archive) throw new Error('DSH npm package was not downloaded');
  execFileSync(resolveTarCommand(), ['-xzf', path.join(stage, archive), '-C', stage]);
  const file = path.join(dir, 'package.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (manifest.name !== dsh.npm || manifest.version !== dsh.version) throw new Error('Unexpected DSH package');
  delete manifest.devDependencies;
  delete manifest.scripts;
  if (dsh.version === '0.2.2-rc.5') manifest.dependencies.zod = '4.6.6';
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2));
  npm(dir, 'install', '--package-lock-only', '--omit=dev', '--ignore-scripts');
  const lockFile = path.join(dir, 'package-lock.json');
  const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  for (const [key, entry] of Object.entries(lock.packages)) {
    for (const name of Object.keys(entry.optionalDependencies || {})) {
      if (heavy(name)) delete entry.optionalDependencies[name];
    }
    if (heavy(key.split('node_modules/').pop())) delete lock.packages[key];
  }
  fs.writeFileSync(lockFile, JSON.stringify(lock, null, 2));
  npm(dir, 'ci', '--omit=dev', '--ignore-scripts');
}

function copyCore(dir) {
  console.log('[WebDSH] Copying pinned local DSH core into an isolated staging directory');
  fs.cpSync(desktop, dir, {
    recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE,
    filter(file) {
      const name = path.relative(desktop, file).split(path.sep).join('/');
      return !heavy(name.split('node_modules/').pop()) && !/\.(?:map|d\.ts|d\.mts|d\.cts)$/.test(name);
    },
  });
}

function prepareEmailSkill() {
  const dir = path.join(root, 'SKILLs', 'imap-smtp-email');
  const lock = JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8'));
  const ready = Object.entries(lock.packages).every(([name, entry]) => {
    if (!name || entry.optional || entry.dev) return true;
    try {
      const installed = JSON.parse(fs.readFileSync(path.join(dir, name, 'package.json'), 'utf8'));
      return installed.version === entry.version;
    } catch { return false; }
  });
  if (ready) return;
  console.log('[WebDSH] Installing locked IMAP/SMTP skill dependencies');
  npm(dir, 'ci', '--omit=dev', '--ignore-scripts');
}

function prepare() {
  prepareEmailSkill();
  if (!force && layout.selected) return layout.selected;
  fs.mkdirSync(base, { recursive: true });
  const stage = fs.mkdtempSync(path.join(base, '.web-stage-'));
  try {
    const dir = path.join(stage, 'package');
    // A desktop build can still be waiting for its optional binaries after
    // installing the full core. Patch an independent copy, never that tree.
    const reusable = !force && layout.hasCore(desktop);
    if (reusable && layout.ready(desktop, false)) {
      copyCore(dir);
    } else {
      if (reusable && !fs.existsSync(path.join(desktop, infoFile))) copyCore(dir);
      else fetchCore(stage, dir);
      if (!layout.hasCore(dir)) throw new Error('Incomplete web DSH core. Retry with DSH_FORCE_BUILD=1.');
      for (const patch of layout.patchFiles) require(patch).apply(dir);
    }
    // Verify real module resolution before publishing. Shell/GUI execution is
    // disabled by the web host and is not needed for this CLI smoke test.
    execFileSync(process.execPath, [path.join(dir, 'lib/bin.js'), '--version'], {
      cwd: dir, env: { ...process.env, HOME: stage, USERPROFILE: stage, DSH_HOME: stage },
      timeout: 30000,
    });
    fs.writeFileSync(path.join(dir, infoFile), JSON.stringify({
      ...metadata, builtAt: new Date().toISOString(), target: path.basename(web),
    }, null, 2) + '\n');
    if (!layout.ready(dir, true)) throw new Error('Invalid web DSH cache');
    const previous = path.join(stage, 'previous');
    if (fs.existsSync(web)) fs.renameSync(web, previous);
    try { fs.renameSync(dir, web); }
    catch (error) {
      if (fs.existsSync(previous)) fs.renameSync(previous, web);
      throw error;
    }
    return web;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

try {
  const dir = prepare();
  console.log('[WebDSH] Ready:', dir, metadata.dshVersion, metadata.patchHash);
} catch (error) {
  console.error('[WebDSH] Failed:', error.message);
  process.exitCode = 1;
}
