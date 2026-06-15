import { writeFile, rename, mkdir } from 'fs/promises';
import { dirname } from 'path';
import { config } from './config.js';
import { getCheckpoint } from './checkpoint.js';

export type MigrationPhase = 'idle' | 'profiles' | 'events' | 'done' | 'paused' | 'error';

export interface LogEntry {
  ts: string;
  level: 'info' | 'warn' | 'error';
  msg: string;
}

export interface Status {
  phase: MigrationPhase;
  pauseReason: string | null;
  currentMonth: string | null;
  monthsComplete: number;
  monthsTotal: number;
  monthsFailed: number;
  eventsInserted: number;
  eventsEstimatedTotal: number;
  profilesInserted: number;
  eventsPerSec: number;
  eventsPerHour: number;
  diskUsedGB: number;
  diskTotalGB: number;
  diskFreeGB: number;
  diskPauseThresholdGB: number;
  startedAt: string;
  lastUpdatedAt: string;
  etaISO: string | null;
  elapsedSeconds: number;
  recentLogs: LogEntry[];
}

const MAX_LOG_LINES = 200;
const recentLogs: LogEntry[] = [];
const speedSamples: { ts: number; count: number }[] = [];
let _status: Status = buildDefault();
let _diskUsedGB = 0;
let _diskTotalGB = 200;
let _diskFreeGB = 200;

function buildDefault(): Status {
  return {
    phase: 'idle',
    pauseReason: null,
    currentMonth: null,
    monthsComplete: 0,
    monthsTotal: 0,
    monthsFailed: 0,
    eventsInserted: 0,
    eventsEstimatedTotal: 800_000_000,
    profilesInserted: 0,
    eventsPerSec: 0,
    eventsPerHour: 0,
    diskUsedGB: 0,
    diskTotalGB: 200,
    diskFreeGB: 200,
    diskPauseThresholdGB: config.import.diskPauseThresholdGB,
    startedAt: new Date().toISOString(),
    lastUpdatedAt: new Date().toISOString(),
    etaISO: null,
    elapsedSeconds: 0,
    recentLogs: [],
  };
}

export function log(msg: string, level: LogEntry['level'] = 'info'): void {
  const entry: LogEntry = { ts: new Date().toISOString(), level, msg };
  recentLogs.push(entry);
  if (recentLogs.length > MAX_LOG_LINES) recentLogs.shift();
  const prefix = level === 'error' ? '✗' : level === 'warn' ? '⚠' : '→';
  console.log(`${prefix} ${msg}`);
}

export function trackSpeed(eventsJustInserted: number): void {
  const now = Date.now();
  speedSamples.push({ ts: now, count: eventsJustInserted });
  // Keep last 60 seconds of samples
  const cutoff = now - 60_000;
  while (speedSamples.length > 0 && speedSamples[0].ts < cutoff) speedSamples.shift();
}

function calcSpeed(): { perSec: number; perHour: number } {
  if (speedSamples.length < 2) return { perSec: 0, perHour: 0 };
  const windowMs = speedSamples[speedSamples.length - 1].ts - speedSamples[0].ts;
  if (windowMs < 1000) return { perSec: 0, perHour: 0 };
  const total = speedSamples.reduce((s, x) => s + x.count, 0);
  const perSec = (total / windowMs) * 1000;
  return { perSec, perHour: perSec * 3600 };
}

export function updateDisk(usedGB: number, totalGB: number, freeGB: number): void {
  _diskUsedGB = usedGB;
  _diskTotalGB = totalGB;
  _diskFreeGB = freeGB;
}

export function setPhase(phase: MigrationPhase, pauseReason?: string): void {
  _status.phase = phase;
  _status.pauseReason = pauseReason ?? null;
}

export function setCurrentMonth(month: string | null): void {
  _status.currentMonth = month;
}

export function setMonthCounts(complete: number, total: number, failed: number): void {
  _status.monthsComplete = complete;
  _status.monthsTotal = total;
  _status.monthsFailed = failed;
}

export function setProfilesInserted(n: number): void {
  _status.profilesInserted = n;
}

export async function flushStatus(): Promise<void> {
  const cp = getCheckpoint();
  const speed = calcSpeed();
  const remaining = Math.max(0, _status.eventsEstimatedTotal - cp.totalEventsInserted);
  const etaISO =
    speed.perSec > 0
      ? new Date(Date.now() + (remaining / speed.perSec) * 1000).toISOString()
      : null;

  _status = {
    ..._status,
    eventsInserted: cp.totalEventsInserted,
    profilesInserted: cp.profilesTotalImported,
    eventsPerSec: Math.round(speed.perSec),
    eventsPerHour: Math.round(speed.perHour),
    diskUsedGB: _diskUsedGB,
    diskTotalGB: _diskTotalGB,
    diskFreeGB: _diskFreeGB,
    startedAt: cp.startedAt,
    lastUpdatedAt: new Date().toISOString(),
    etaISO,
    elapsedSeconds: Math.floor((Date.now() - new Date(cp.startedAt).getTime()) / 1000),
    recentLogs: [...recentLogs].slice(-50),
    // @ts-ignore — extend status with checkpoint months for dashboard
    months: cp.months,
  };

  const file = config.import.statusFile;
  const tmp = file + '.tmp';
  await mkdir(dirname(file), { recursive: true });
  await writeFile(tmp, JSON.stringify(_status), 'utf-8');
  await rename(tmp, file);
}

export function getStatus(): Status {
  return _status;
}

// Flush status every 3 seconds automatically
let _flushInterval: NodeJS.Timeout | null = null;
export function startStatusFlush(): void {
  if (_flushInterval) return;
  _flushInterval = setInterval(() => { flushStatus().catch(() => {}); }, 3000);
}
export function stopStatusFlush(): void {
  if (_flushInterval) { clearInterval(_flushInterval); _flushInterval = null; }
}
