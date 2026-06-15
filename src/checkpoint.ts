import { readFile, writeFile, rename, mkdir } from 'fs/promises';
import { existsSync } from 'fs';
import { dirname } from 'path';
import { config } from './config.js';

export type MonthStatus = 'pending' | 'in_progress' | 'done' | 'failed';

export interface MonthRecord {
  status: MonthStatus;
  eventsInserted: number;
  sessionsInserted: number;
  skippedLines: number;
  completedAt?: string;
  failedReason?: string;
}

export interface Checkpoint {
  version: number;
  profilesDone: boolean;
  profilesLastSessionId: string | null;
  profilesTotalImported: number;
  months: Record<string, MonthRecord>;
  totalEventsInserted: number;
  totalSessionsInserted: number;
  startedAt: string;
  lastUpdatedAt: string;
}

const DEFAULT: Checkpoint = {
  version: 1,
  profilesDone: false,
  profilesLastSessionId: null,
  profilesTotalImported: 0,
  months: {},
  totalEventsInserted: 0,
  totalSessionsInserted: 0,
  startedAt: new Date().toISOString(),
  lastUpdatedAt: new Date().toISOString(),
};

let _checkpoint: Checkpoint = { ...DEFAULT };

export async function loadCheckpoint(): Promise<Checkpoint> {
  const file = config.import.checkpointFile;
  if (!existsSync(file)) {
    _checkpoint = { ...DEFAULT, startedAt: new Date().toISOString() };
    return _checkpoint;
  }
  try {
    const raw = await readFile(file, 'utf-8');
    _checkpoint = JSON.parse(raw);
    return _checkpoint;
  } catch {
    console.error('[checkpoint] Could not parse checkpoint.json — starting fresh');
    _checkpoint = { ...DEFAULT, startedAt: new Date().toISOString() };
    return _checkpoint;
  }
}

export function getCheckpoint(): Checkpoint {
  return _checkpoint;
}

export async function saveCheckpoint(partial?: Partial<Checkpoint>): Promise<void> {
  if (partial) Object.assign(_checkpoint, partial);
  _checkpoint.lastUpdatedAt = new Date().toISOString();

  const file = config.import.checkpointFile;
  const tmp = file + '.tmp';
  await mkdir(dirname(file), { recursive: true });
  await writeFile(tmp, JSON.stringify(_checkpoint, null, 2), 'utf-8');
  await rename(tmp, file);
}

export async function setMonthStatus(
  month: string,
  status: MonthStatus,
  extra: Partial<MonthRecord> = {}
): Promise<void> {
  if (!_checkpoint.months[month]) {
    _checkpoint.months[month] = { status: 'pending', eventsInserted: 0, sessionsInserted: 0, skippedLines: 0 };
  }
  Object.assign(_checkpoint.months[month], { status, ...extra });
  await saveCheckpoint();
}

export async function addEventsInserted(month: string, count: number, sessions: number): Promise<void> {
  if (!_checkpoint.months[month]) {
    _checkpoint.months[month] = { status: 'in_progress', eventsInserted: 0, sessionsInserted: 0, skippedLines: 0 };
  }
  _checkpoint.months[month].eventsInserted += count;
  _checkpoint.months[month].sessionsInserted += sessions;
  _checkpoint.totalEventsInserted += count;
  _checkpoint.totalSessionsInserted += sessions;
  await saveCheckpoint();
}
