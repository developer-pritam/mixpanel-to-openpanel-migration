import { execSync } from 'child_process';
import { existsSync, unlinkSync } from 'fs';
import { config } from './config.js';
import { log, updateDisk, setPhase, flushStatus } from './status.js';

export interface DiskInfo {
  usedGB: number;
  totalGB: number;
  freeGB: number;
}

export function getDiskInfo(path = '/'): DiskInfo {
  try {
    // df -BG returns sizes in GiB; parse the data line
    const out = execSync(`df -BG "${path}"`, { encoding: 'utf-8' });
    const lines = out.trim().split('\n');
    const parts = lines[1].trim().split(/\s+/);
    const totalGB = parseInt(parts[1]);
    const usedGB = parseInt(parts[2]);
    const freeGB = parseInt(parts[3]);
    return { usedGB, totalGB, freeGB };
  } catch {
    return { usedGB: 0, totalGB: 200, freeGB: 200 };
  }
}

export function isPauseFlagSet(): boolean {
  return existsSync(config.import.pauseFlagFile);
}

export function clearPauseFlag(): void {
  if (isPauseFlagSet()) {
    try { unlinkSync(config.import.pauseFlagFile); } catch {}
  }
}

export function writePauseFlag(): void {
  try {
    const { writeFileSync } = require('fs');
    writeFileSync(config.import.pauseFlagFile, 'paused\n', 'utf-8');
  } catch {}
}

/**
 * Checks disk space and pause flag. If either triggers, enters a wait loop
 * polling every 60s until the condition clears. Returns when safe to continue.
 */
export async function waitIfPausedOrLowDisk(): Promise<void> {
  while (true) {
    const disk = getDiskInfo(config.import.tempDir);
    updateDisk(disk.usedGB, disk.totalGB, disk.freeGB);
    await flushStatus();

    const lowDisk = disk.freeGB < config.import.diskPauseThresholdGB;
    const paused = isPauseFlagSet();

    if (!lowDisk && !paused) return;

    if (lowDisk) {
      log(
        `Auto-paused: disk free ${disk.freeGB} GB < threshold ${config.import.diskPauseThresholdGB} GB. ` +
        `Expand your disk then it will auto-resume.`,
        'warn'
      );
      setPhase('paused', `Low disk: ${disk.freeGB} GB free`);
    }

    if (paused) {
      log('Paused by PAUSE flag. Remove the file or click Resume in dashboard to continue.', 'warn');
      setPhase('paused', 'Manual pause');
    }

    await flushStatus();
    await sleep(60_000);

    // After sleep, re-check. If PAUSE flag is gone and disk is OK we resume.
    const diskNow = getDiskInfo(config.import.tempDir);
    updateDisk(diskNow.usedGB, diskNow.totalGB, diskNow.freeGB);
    const stillLow = diskNow.freeGB < config.import.diskPauseThresholdGB;
    const stillPaused = isPauseFlagSet();

    if (!stillLow && !stillPaused) {
      log('Resuming migration.', 'info');
      setPhase('events');
    }
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function startDiskMonitor(): NodeJS.Timeout {
  return setInterval(() => {
    const disk = getDiskInfo(config.import.tempDir);
    updateDisk(disk.usedGB, disk.totalGB, disk.freeGB);
  }, 30_000);
}
