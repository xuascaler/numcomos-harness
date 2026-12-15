import { expect, test, vi } from 'vitest';

import { Ops } from '../contract';
import { settingsPatch } from './kubernetes';
import { modelList, probe, seal, unlock, vaultKey } from './providers';

const endpoint = 'https://model.example/v1/chat/completions';

test('provider secrets are bound to the profile and endpoint with randomized encryption', () => {
  expect(vaultKey()).toBeUndefined();
  expect(() => vaultKey('invalid')).toThrow();
  const vault = vaultKey('ba'.repeat(32))!;
  const ciphertext = seal(vault, 'one', endpoint, 'private');
  const row = { id: 'one', endpoint, ciphertext };
  expect(ciphertext).not.toEqual(seal(vault, 'one', endpoint, 'private'));
  expect(unlock(vault, row)).toBe('private');
  expect(() => unlock(vault, { ...row, id: 'two' })).toThrow();
  expect(() => unlock(vault, { ...row, endpoint: endpoint + '/other' })).toThrow();
  expect(() => unlock(Buffer.alloc(32), row)).toThrow();
});

test('model list maps to the default and allowlist in one Secret patch', () => {
  for (const ids of [[], [''], ['a,b'], ['x\ny'], [1], Array(51).fill('a')]) expect(() => modelList(ids)).toThrow();
  const models = modelList(['main','main','other']);
  expect(settingsPatch('alice', { action: Ops.provider, endpoint, key: 'private', models }, 'operation-id').data)
    .toMatchObject({ data: { MODEL: Buffer.from('main').toString('base64'), MODEL_ALLOWLIST: Buffer.from('other').toString('base64') } });
});

test('discovery and completion probes reject redirects and never return response bodies or credentials', async () => {
  const mock = vi.spyOn(globalThis, 'fetch');
  try {
    mock.mockResolvedValueOnce(Response.json({ data: [{ id: 'main' }, { id: 'private' }, { id: 'bad,id' }, { id: 'main' }] }));
    expect(await probe(endpoint, 'private')).toEqual(['main']);
    expect(mock).toHaveBeenCalledWith('https://model.example/v1/models', expect.objectContaining({ redirect: 'error', method: 'GET' }));
    mock.mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'private' } }] }));
    expect(await probe(endpoint, 'private', 'main')).toEqual([]);
    expect(mock).toHaveBeenLastCalledWith(endpoint, expect.objectContaining({ redirect: 'error', method: 'POST' }));
    mock.mockResolvedValueOnce(new Response('private', { status: 401 }));
    await expect(probe(endpoint, 'private')).rejects.toThrow('Provider unavailable');
  } finally { mock.mockRestore(); }
});
