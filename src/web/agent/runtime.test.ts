import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { expect, test } from 'vitest';

import { runtimeLayout } from './runtime.cjs';

test('prefers a complete desktop runtime, drops stale builds and never reselects wrong-platform caches', () => {
  const root = mkdtempSync(join(tmpdir(), 'lobster-runtime-test-'));
  const dsh = { npm: 'test-runtime', version: '1.0.0', pnpm: '9.1.1' };
  function write(path: string, value: unknown) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(value));
  }
  try {
    write(join(root, 'package.json'), { dsh });
    const patch = join(root, 'scripts/dsh-patches', dsh.version, '01.cjs');
    write(patch, 'original');
    const layout = runtimeLayout(root);
    expect(layout.selected).toBeNull();
    for (const dir of [layout.current, layout.web]) {
      write(join(dir, 'package.json'), { name: dsh.npm, version: dsh.version });
      write(join(dir, 'lib/bin.js'), '');
      write(join(dir, 'node_modules/@deepseek-ai/dsh-base/package.json'), {});
      write(join(dir, 'node_modules/@deepseek-ai/dsh-web-app/package.json'), {});
      write(join(dir, 'node_modules/@deepseek-ai/dsh-web-frontend/dist/index.html'), '');
      write(join(dir, layout.infoFile), layout.metadata);
    }
    expect(runtimeLayout(root).selected).toBe(layout.web);
    write(join(layout.current, 'package-manager/pnpm/package.json'), { version: dsh.pnpm });
    expect(runtimeLayout(root).selected).toBe(layout.current);
    write(join(layout.current, layout.infoFile), { ...layout.metadata, platform: 'other' });
    expect(runtimeLayout(root).selected).toBe(layout.web);
    write(patch, 'changed');
    expect(runtimeLayout(root).selected).toBeNull();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
