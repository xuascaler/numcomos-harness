import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';

import postgres from 'postgres';
import { expect, test } from 'vitest';

import { type Fleet, Route, ServiceRole } from '../contract';
import { platform } from './platform';
import { hash } from './tenants';

const database = process.env.TEST_DATABASE_URL;
test.skipIf(!database)('admin sees distinct live instances, ignores stale heartbeats and tracks graceful shutdown', async () => {
  const owner = 'ops' + Date.now();
  const token = randomUUID();
  const options = { database: database!, users: [{ id: owner, loginHash: hash(token), workerToken: randomUUID() }],
    admins: [owner], idleMs: 60000 };
  const sql = postgres(database!);
  const control = await platform(options);
  const scheduler = await platform(options);
  const expired = randomUUID();
  let stopped = false;
  try {
    control.server.listen(0, '127.0.0.1');
    await once(control.server, 'listening');
    const url = 'http://127.0.0.1:' + (control.server.address() as AddressInfo).port + Route.ops;
    const read = async () => {
      const data: Fleet = await (await fetch(url, { headers: { authorization: 'Bearer ' + token } })).json();
      return data.services;
    };
    await control.pulse(ServiceRole.control);
    await sql`INSERT INTO lobster_service_heartbeats VALUES(${expired},${ServiceRole.scheduler},now()-interval '36 seconds')`;
    expect(await read()).toMatchObject({ controls: 1, schedulers: 0, requests: 0, changes: 0 });
    await scheduler.pulse(ServiceRole.scheduler);
    await scheduler.pulse(ServiceRole.scheduler);
    const active = await read();
    expect(active).toMatchObject({ controls: 1, schedulers: 1 });
    expect(active?.schedulerSeen).toBeTruthy();
    await scheduler.close();
    stopped = true;
    expect((await read())?.schedulers).toBe(0);
  } finally {
    await sql`DELETE FROM lobster_service_heartbeats WHERE id=${expired}`;
    control.server.close();
    if (!stopped) await scheduler.close();
    await control.close();
    await sql.end();
  }
});
