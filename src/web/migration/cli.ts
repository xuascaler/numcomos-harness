import { ImportMode, migrateVolume } from './legacyVolume';

const mode = process.argv[2] ?? ImportMode.Plan;
const { source, workspace, counts } = migrateVolume(mode as Parameters<typeof migrateVolume>[0],
  process.env.RUNTIME_OWNER ?? '', '/legacy', '/data');
console.log(JSON.stringify({ mode, owner: source.owner, files: workspace.files, ...counts }));
