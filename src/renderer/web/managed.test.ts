import { LocalSocket } from '@shared/localWeb/constants';
import { expect, test } from 'vitest';

import { socketUrl } from './managed';

test('uses the page host and the active account for managed secure sockets only', () => {
  expect(socketUrl(LocalSocket.Path, { protocol: 'http:', host: 'localhost:5180' }))
    .toBe('ws://localhost:5180' + LocalSocket.Path);
  expect(socketUrl(LocalSocket.Path, { protocol: 'https:', host: 'web.example.test' }, 'alice'))
    .toBe('wss://web.example.test' + LocalSocket.Path + '?account=alice');
});
