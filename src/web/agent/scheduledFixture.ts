import Database from 'better-sqlite3';

import { LobsterScheduler, type LobsterSchedulerExecutor } from '../../main/scheduledTask/lobsterScheduler';
import { DeliveryMode, PayloadKind, ScheduleKind, SessionTarget, WakeMode } from '../../scheduledTask/constants';

export function scheduledFixture(agentId: string, execute: LobsterSchedulerExecutor) {
  const db = new Database(':memory:');
  const scheduler = new LobsterScheduler({ db, executor: execute });
  const task = scheduler.createTask({
    agentId, name: 'Report', description: '', enabled: true,
    sessionTarget: SessionTarget.Isolated, wakeMode: WakeMode.Now,
    schedule: { kind: ScheduleKind.Every, everyMs: 60_000 },
    payload: { kind: PayloadKind.AgentTurn, message: 'Scheduled run', timeoutSeconds: 25 },
    delivery: { mode: DeliveryMode.None },
  });
  return { task, scheduler, close: () => db.close() };
}
