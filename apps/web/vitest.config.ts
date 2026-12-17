import { fileURLToPath } from 'node:url';

export default { resolve: { alias: { 'fast-xml-parser': fileURLToPath(new URL('./node_modules/fast-xml-parser/src/fxp.js', import.meta.url)), fflate: fileURLToPath(new URL('./node_modules/fflate/esm/index.mjs', import.meta.url)) } },
  test: { include: ['api/**/*.test.ts'] } };
