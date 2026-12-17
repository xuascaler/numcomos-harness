import { readdirSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';

const types: Record<string, string> = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
  '.woff': 'font/woff', '.json': 'application/json', '.wasm': 'application/wasm', '.ttf': 'font/ttf', '.mp3': 'audio/mpeg',
};

// Only serve files present in the Vite output at startup. Never resolve a request as a filesystem path.
export function rendererAssets(directory = '../../dist-web/enterprise') {
  const files = new Map<string, string>([['/app.js', 'dist/app.js'], ['/app.css', 'dist/app.css']]);
  for (const file of readdirSync(directory, { withFileTypes: true, recursive: true })) {
    if (!file.isFile()) continue;
    const full = join(file.parentPath, file.name);
    const path = full.slice(join(directory, '.').length).replace(/\\/g, '/');
    files.set(path, full);
  }
  const home = files.get('/index.html');
  if (!home) throw new Error('Run npm run web:enterprise in the repository root first');
  files.set('/', home);
  return (url: string) => {
    const file = files.get(url.split('?')[0]);
    return file ? { type: types[extname(file)] ?? 'application/octet-stream', body: readFileSync(file) } : undefined;
  };
}
