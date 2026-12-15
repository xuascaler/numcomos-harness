import { fileURLToPath } from 'node:url';

export default { resolve: { alias: { fflate: fileURLToPath(new URL('./node_modules/fflate/esm/index.mjs', import.meta.url)) } },
  test: { include: ['api/**/*.test.ts'] } };
