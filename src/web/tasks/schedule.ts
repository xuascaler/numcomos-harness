import { type TaskInput, TaskSchedule } from './constants';

const validFields = new Set(['title', 'prompt', 'schedule', 'time', 'date', 'weekday']);

export function parseTask(data: Record<string, unknown>): TaskInput | undefined {
  if (Object.keys(data).some(key => !validFields.has(key))) return;
  const { title, prompt, schedule, time, date, weekday } = data;
  if (typeof title !== 'string' || !title.trim() || title.length > 200
    || typeof prompt !== 'string' || !prompt.trim() || prompt.length > 64_000
    || typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return;
  const base = { title: title.trim(), prompt: prompt.trim(), time };
  switch (schedule) {
    case TaskSchedule.Once:
      if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
      return { ...base, schedule, date };
    case TaskSchedule.Weekly:
      if (typeof weekday !== 'number' || !Number.isInteger(weekday) || weekday < 0 || weekday > 6) return;
      return { ...base, schedule, weekday };
    case TaskSchedule.Daily:
      return { ...base, schedule };
  }
}

/** Local calendar arithmetic preserves the chosen wall time across DST changes. */
export function nextRun(input: TaskInput, after: number): number | null {
  const [hour, minute] = input.time.split(':').map(Number);
  const valid = (date: Date) => date.getTime() > after && date.getHours() === hour && date.getMinutes() === minute;
  if (input.schedule === TaskSchedule.Once) {
    const [year, month, day] = input.date!.split('-').map(Number);
    const date = new Date(year, month - 1, day, hour, minute);
    if (!valid(date) || date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
    return date.getTime();
  }
  const now = new Date(after);
  const weekly = input.schedule === TaskSchedule.Weekly;
  const start = weekly ? (input.weekday! - now.getDay() + 7) % 7 : 0;
  // Skip a nonexistent local time during a spring-forward transition.
  for (let offset = start; offset <= 14; offset += weekly ? 7 : 1) {
    const candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, hour, minute);
    if (valid(candidate)) return candidate.getTime();
  }
  return null;
}
