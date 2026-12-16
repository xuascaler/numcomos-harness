import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';

import type postgres from 'postgres';

import { Catalog, type ModelProvider } from '../contract';
import { audit, Invalid } from './center';
import type { Settings } from './kubernetes';

type Stored = ModelProvider & { ciphertext: string };
type Tx = postgres.TransactionSql;
type Input = Record<string, unknown>;
const algorithm = 'aes-256-gcm';

export function vaultKey(key?: string) {
  if (!key) return undefined;
  if (!/^[a-f0-9]{64}$/i.test(key)) throw new Error('Invalid PROVIDER_VAULT_KEY');
  return Buffer.from(key, 'hex');
}

export function seal(vault: Buffer, id: string, endpoint: string, key: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv(algorithm, vault, iv);
  cipher.setAAD(Buffer.from(JSON.stringify([id, endpoint])));
  const body = Buffer.concat([cipher.update(key), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}

export function unlock(vault: Buffer, profile: Pick<Stored, 'id' | 'endpoint' | 'ciphertext'>) {
  const bytes = Buffer.from(profile.ciphertext, 'base64');
  const cipher = createDecipheriv(algorithm, vault, bytes.subarray(0, 12));
  cipher.setAuthTag(bytes.subarray(12, 28));
  cipher.setAAD(Buffer.from(JSON.stringify([profile.id, profile.endpoint])));
  return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString();
}

export async function findProvider(tx: Tx, data: Input) {
  if (typeof data.id !== 'string' || !/^[a-f0-9-]{36}$/.test(data.id)) throw new Invalid();
  const [row] = await tx<Stored[]>`SELECT * FROM lobster_providers WHERE id=${data.id} FOR UPDATE`;
  return row?.revision === data.revision ? row : undefined;
}

const validModel = (id: unknown): id is string => typeof id === 'string' && /^[^,\s\x00-\x1f\x7f]{1,160}$/.test(id);

export function modelList(value: unknown) {
  if (!Array.isArray(value) || !value.length || value.length > 50 || !value.every(validModel)) throw new Invalid();
  return [...new Set(value)];
}

export async function probe(endpoint: string, key: string, model?: string) {
  const url = model ? endpoint : endpoint.replace(/\/chat\/completions$/, '/models');
  const response = await fetch(url, {
    method: model ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: model ? JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 }) : undefined,
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('Provider unavailable');
  }
  let size = 0;
  const parts = [];
  for await (const chunk of response.body) {
    if ((size += chunk.length) > 1048576) throw new Error('Provider response too large');
    parts.push(chunk);
  }
  const result = JSON.parse(Buffer.concat(parts).toString());
  if (model && result?.choices?.[0]?.message) return [];
  if (model || !Array.isArray(result?.data)) throw new Error('Invalid provider response');
  const ids = result.data.map((item: { id?: string } | null) => item?.id)
    .filter((id: unknown) => validModel(id) && !id.includes(key));
  return [...new Set<string>(ids)].slice(0, 500);
}

export async function manageProvider(tx: Tx, settings: Settings, actor: string, data: Input) {
  const { action, name, endpoint, key } = data;
  const { vault, endpoints } = settings;
  if (!vault || typeof action !== 'string') return { status: 403 };
  const old = data.id === undefined ? undefined : await findProvider(tx, data);
  if (data.id !== undefined && !old) return { status: 409 };
  const id = old?.id ?? randomUUID();
  if (old && (action === Catalog.save || action === Catalog.remove) &&
    (await tx`SELECT 1 FROM lobster_changes WHERE resolved IS NULL AND intent->>'provider'=${id} LIMIT 1`).length) {
    return { status: 409 };
  }
  if (action === Catalog.remove) {
    if (!old) return { status: 400 };
    if ((await tx`SELECT 1 FROM lobster_runtimes WHERE provider_id=${id} LIMIT 1`).length) return { status: 409 };
    await tx`DELETE FROM lobster_providers WHERE id=${id}`;
  } else {
    if (typeof endpoint !== 'string' || !endpoints.includes(endpoint)) return { status: 400 };
    if (typeof key !== 'string' || (key ? !/^[!-~]{1,4096}$/.test(key) : old?.endpoint !== endpoint)) return { status: 400 };
    const secret = key || unlock(vault, old!);
    if (action === Catalog.discover || action === Catalog.test) {
      const model = action === Catalog.test ? modelList(data.models)[0] : undefined;
      await audit(tx, actor, action, id);
      return { status: 200, runProbe: () => probe(endpoint, secret, model) };
    }
    if (action !== Catalog.save || typeof name !== 'string' || !name.trim() || name.length > 80) return { status: 400 };
    const models = modelList(data.models);
    const ciphertext = seal(vault, id, endpoint, secret);
    if (old) {
      await tx`UPDATE lobster_providers SET name=${name.trim()},endpoint=${endpoint},models=${tx.json(models)},
        ciphertext=${ciphertext},revision=revision+1 WHERE id=${id}`;
    } else {
      await tx`INSERT INTO lobster_providers(id,name,endpoint,models,ciphertext)
        VALUES(${id},${name.trim()},${endpoint},${tx.json(models)},${ciphertext})`;
    }
  }
  await audit(tx, actor, action, id);
  return { status: 200 };
}
