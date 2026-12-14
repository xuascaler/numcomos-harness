// Keep the launcher in the user's terminal. Only restart an already healthy
// service after an unexpected exit. No login item or persistent daemon.
const { fork } = require('node:child_process');
const path = require('node:path');

const stopSignals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const separateGroup = process.platform !== 'win32';
let worker;
let stopping = false;
let retry;
let lastFailure = -Infinity;

function start() {
  let listening = false;
  const child = worker = fork(path.resolve(__dirname, '../dist-web/agent.cjs'), [], {
    stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    detached: separateGroup,
  });
  child.on('message', message => {
    if (message?.listening === true) listening = true;
  });
  child.on('error', () => console.error('[LocalWeb] Service process error'));
  child.once('close', (code, signal) => {
    worker = undefined;
    if (stopping || code === 0 || stopSignals.includes(signal)) return;
    console.error('[LocalWeb] Service exited', new Date().toISOString(), { code, signal });
    if (separateGroup && child.pid) {
      // The worker owns its own process group. Release its DSH child and
      // session locks before a replacement server may open the same profile.
      try { process.kill(-child.pid, 'SIGTERM'); } catch (error) {
        if (error.code !== 'ESRCH') {
          console.error('[LocalWeb] Cannot stop previous runtime');
          process.exitCode = 1;
          return;
        }
      }
    }
    const now = performance.now();
    if (!listening || now - lastFailure < 60_000) {
      process.exitCode = code || 1;
      return;
    }
    lastFailure = now;
    console.warn('[LocalWeb] Restarting after interruption. No chat requests will be replayed.');
    retry = setTimeout(start, 1_000);
  });
}

for (const signal of stopSignals) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    clearTimeout(retry);
    worker?.kill('SIGTERM');
  });
}
start();
