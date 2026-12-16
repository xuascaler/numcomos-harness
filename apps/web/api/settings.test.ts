import { expect, test } from 'vitest';

import { Ops } from '../contract';
import { changeFor, modelEndpoints, settingsPatch } from './kubernetes';

test('quota patch verifies zero replicas and targets only the worker limits', () => {
  const limits = { cpu: 500, memory: 768 };
  for (const invalid of [{ cpu: 499 }, { cpu: 16001 }, { memory: 65537 }, { memory: 900.5 }]) {
    expect(changeFor(Ops.quota, { ...limits, ...invalid }, [])).toBeUndefined();
  }
  const patch = settingsPatch('alice', { action: Ops.quota, ...limits }, 'quota-id');
  expect(patch.path).toMatch(/deployments\/lobster-u-alice$/);
  expect(patch.data).toEqual([
    { op: 'test', path: '/spec/replicas', value: 0 },
    { op: 'test', path: '/spec/template/spec/containers/0/name', value: 'api' },
    { op: 'add', path: '/spec/template/metadata/labels/lobster-change', value: 'quota-id' },
    { op: 'replace', path: '/spec/template/spec/containers/0/resources/limits/cpu', value: '500m' },
    { op: 'replace', path: '/spec/template/spec/containers/0/resources/limits/memory', value: '768Mi' },
  ]);
});

test('credential replacement requires a fresh key and exact HTTPS endpoint from the operator list', () => {
  const endpoint = 'https://model.example/v1/chat/completions';
  const endpoints = modelEndpoints(endpoint);
  for (const invalid of ['http://model.example/chat/completions', endpoint + '?key=1',
    'https://user:pass@model.example/chat/completions']) expect(() => modelEndpoints(invalid)).toThrow();
  for (const data of [{ endpoint }, { endpoint: endpoint + '/other', key: 'secret' }, { endpoint, key: 'a\nb' }]) {
    expect(changeFor(Ops.provider, data, endpoints)).toBeUndefined();
  }
  const change = changeFor(Ops.provider, { endpoint, key: 'secret', WEB_TOKEN: 'ignored' }, endpoints)!;
  const patch = settingsPatch('alice', change, 'provider-id');
  expect(patch.path).toMatch(/secrets\/lobster-u-alice-model$/);
  expect(patch.data).toEqual({ metadata: { labels: { 'lobster-change': 'provider-id' } }, data: {
    MODEL_PROVIDER_ID: null, MODEL: null, MODEL_ALLOWLIST: null,
    MODEL_ENDPOINT: Buffer.from(endpoint).toString('base64'), MODEL_API_KEY: Buffer.from('secret').toString('base64'),
  } });
  expect(settingsPatch('alice', { action: Ops.resetProvider }, 'reset-id').data)
    .toEqual({ metadata: { labels: { 'lobster-change': 'reset-id' } }, data: { MODEL_PROVIDER_ID: null, MODEL: null, MODEL_ALLOWLIST: null, MODEL_ENDPOINT: null, MODEL_API_KEY: null } });
});
