import type postgres from 'postgres';

import { type Metrics, Observe, Route } from '../contract';

export function observation(method: string | undefined, path: string, header?: string | string[]) {
  if (method !== 'GET') return false;
  if (path === Route.approvals) return true;
  if (header !== Observe.enabled) return false;
  const route = path.split('?')[0];
  return route === Route.agent || route === Route.runs || route === Route.tasks ||
    /^\/api\/(tasks\/[a-f0-9-]{36}\/runs|runs\/[a-f0-9-]{36}\/events)$/.test(route);
}

type Sample = { sleeping: boolean; generation: string | null; checked: string; metrics: Metrics | null };

// An observation never starts a worker, changes last_active, or protects an idle worker from sleep.
export async function observe(sql: postgres.Sql, owner: string) {
  const [sample] = await sql<Sample[]>`UPDATE lobster_runtimes SET polls=polls+1,
    sleeping_polls=sleeping_polls+sleeping::int WHERE owner=${owner}
    RETURNING sleeping,generation,checked,metrics`;
  return sample;
}
