import { randomUUID } from 'node:crypto';

import { afterEach, describe, expect, test, vi } from 'vitest';

import { Media as M, MediaProtocol as P } from '../../../../src/shared/localWeb/media';
import { seal } from '../providers';
import { generate, type Profile } from './adapters';
import { available, mediaSettings } from './catalog';
import { bucketSettings, imageType } from './storage';

const endpoint = 'https://api.example.com/v1';
const config = { vault: Buffer.alloc(32, 4), endpoints: [endpoint], downloads: ['https://cdn.example.com'] };
const id = randomUUID();
const profile: Profile = { id, endpoint, label: 'Test', model: 'gpt-image-1', revision: 1, kind: M.Image,
  micros: 12000, reference: true, enabled: true, rollout: 50, protocol: P.Images, seconds: 0,
  ciphertext: seal(config.vault, id, endpoint, 'test-key') };
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aFZkAAAAASUVORK5CYII=';
const work = { id: randomUUID(), prompt: 'A lake', reference: null, remote: null };
const signal = new AbortController().signal;
afterEach(() => { vi.unstubAllGlobals(); });

describe('enterprise media adapters', () => {
  test('rejects unexpected origins, invalid images and incomplete credentials', () => {
    for (const base of ['http://bad.test','https://u:p@bad.test','https://bad.test/v1?q=1']) {
      expect(() => mediaSettings({ MEDIA_PROVIDER_BASES: base })).toThrow();
    }
    expect(() => bucketSettings({ MEDIA_S3_URL: 'https://example.com/media' })).toThrow();
    expect(() => imageType(Buffer.from('<svg/>'))).toThrow();
    expect(imageType(Buffer.from(png, 'base64'))).toBe('image/png');
    expect(available({ ...profile, rollout: 0 }, 'alice')).toBe(false);
    expect(available({ ...profile, rollout: 100 }, 'alice')).toBe(true);
    expect(available({ ...profile, rollout: 100, enabled: false }, 'alice')).toBe(false);
  });

  test('uses administrator credentials for the API only, and blocks redirects', async () => {
    const mock = vi.fn().mockResolvedValueOnce(Response.json({ data: [{ url: 'https://cdn.example.com/a' }] }))
      .mockResolvedValueOnce(new Response('data')).mockResolvedValueOnce(Response.json({ data: [{ url: 'https://outside.example/a' }] }));
    vi.stubGlobal('fetch', mock);
    await generate(config, profile, work, signal);
    expect(mock.mock.calls[0][0]).toBe(endpoint + '/images/generations');
    expect(mock.mock.calls[0][1].headers.authorization).toBe('Bearer test-key');
    expect(mock.mock.calls[1][1].headers).toBeUndefined();
    expect(mock.mock.calls[1][1].redirect).toBe('error');
    await expect(generate(config, profile, work, signal)).rejects.toThrow();
    expect(mock).toHaveBeenCalledTimes(3);
  });

  test('sends edits as multipart and decodes image results', async () => {
    const mock = vi.fn().mockResolvedValue(Response.json({ data: [{ b64_json: png }] }));
    vi.stubGlobal('fetch', mock);
    const result = await generate(config, profile, { ...work, reference: Buffer.from(png,'base64') }, signal);
    expect(mock.mock.calls[0][0]).toBe(endpoint + '/images/edits');
    expect(mock.mock.calls[0][1].body.get('image').type).toBe('image/png');
    expect('asset' in result && Buffer.from(await result.asset.arrayBuffer()).toString('base64')).toBe(png);
  });

  test.each([P.Video, P.Sora, P.Seedance, P.Wan])('persists the upstream id before querying %s', async protocol => {
    const p = { ...profile, kind: M.Video, protocol, seconds: 5, model: 'video-test' };
    const mock = vi.fn().mockResolvedValueOnce(Response.json(protocol === P.Wan ?
      { output: { task_status: 'PENDING', task_id: 'task-1' } } : { id: 'task-1', status: 'queued' }))
      .mockResolvedValueOnce(Response.json(protocol === P.Wan ?
        { output: { task_status: 'FAILED' } } : { id: 'task-1', status: 'failed' }));
    vi.stubGlobal('fetch', mock);
    expect(await generate(config,p,{ ...work, reference: Buffer.from(png,'base64') },signal)).toMatchObject({ remote: 'task-1' });
    expect(await generate(config,p,{ ...work, remote: 'task-1' },signal)).toEqual({ rejected: true });
    expect(mock.mock.calls[0][1].method).toBe('POST');
    expect(mock.mock.calls[1][1].method).toBe('GET');
    expect(mock.mock.calls[1][0]).toContain('/task-1');
  });
});
