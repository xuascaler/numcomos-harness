import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from 'vitest';

const launch = (worker: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'lobster-web-launch-'));
  try {
    const script = join(dir, 'scripts', 'run-local-web.cjs');
    mkdirSync(join(dir, 'scripts'));
    mkdirSync(join(dir, 'dist-web'));
    copyFileSync('scripts/run-local-web.cjs', script);
    writeFileSync(join(dir, 'dist-web', 'agent.cjs'),
      "require('node:fs').appendFileSync('calls', '1');\n" + worker);
    const result = spawnSync(process.execPath, [script], { cwd: dir, encoding: 'utf8', timeout: 8_000 });
    expect(result.error).toBeUndefined();
    return { code: result.status, starts: readFileSync(join(dir, 'calls'), 'utf8').length };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test('an interrupted service gets one restart and a second crash stops the launcher', () => {
  expect(launch('process.send({listening:true},()=>process.exit(23));')).toEqual({ code: 23, starts: 2 });
});

test('a startup failure or normal shutdown never triggers a restart', () => {
  expect(launch('process.exit(14);')).toEqual({ code: 14, starts: 1 });
  expect(launch('process.send({listening:true},()=>process.exit(0));')).toEqual({ code: 0, starts: 1 });
});
