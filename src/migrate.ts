/**
 * Main migration orchestrator.
 * Run: npx tsx src/migrate.ts
 *
 * Reads from Mixpanel, transforms events, reconstructs sessions,
 * and inserts directly into ClickHouse. Checkpoint-based — safe to
 * stop and restart at any time.
 */

import './config.js'; // validate env early
import { createReadStream, existsSync, unlinkSync } from 'fs';
import { mkdir, unlink } from 'fs/promises';
import { createInterface } from 'readline';
import { join } from 'path';

import { config } from './config.js';
import {
  loadCheckpoint, saveCheckpoint, getCheckpoint,
  setMonthStatus, addEventsInserted,
} from './checkpoint.js';
import {
  log, setPhase, setCurrentMonth, setMonthCounts,
  startStatusFlush, stopStatusFlush, flushStatus, trackSpeed, updateDisk,
} from './status.js';
import {
  getDiskInfo, waitIfPausedOrLowDisk,
  isPauseFlagSet, startDiskMonitor, sleep,
} from './disk.js';
import {
  downloadMonthToFile, fetchProfilePage,
  generateMonths, monthBounds,
} from './mixpanel.js';
import { transformMixpanelEvent } from './transform.js';
import { reconstructSessions } from './sessions.js';
import { insertEvents, insertSessions, countEventsForMonth, closeClickHouseClient } from './clickhouse.js';
import { importProfiles } from './profiles.js';
import { startDashboardServer } from './server.js';

let shuttingDown = false;

function setupSignalHandlers() {
  const handler = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`Received ${signal} — saving checkpoint and pausing gracefully …`, 'warn');
    setPhase('paused', `Signal ${signal}`);
    await flushStatus();
    await saveCheckpoint();
    await closeClickHouseClient();
    stopStatusFlush();
    process.exit(0);
  };
  process.on('SIGINT', () => handler('SIGINT'));
  process.on('SIGTERM', () => handler('SIGTERM'));
}

/**
 * Streams a JSONL file and transforms each line to OpenPanel events.
 */
async function transformFile(
  filePath: string
): Promise<{ events: import('./transform.js').OpenPanelEvent[], skipped: number }> {
  return new Promise((resolve, reject) => {
    const events: import('./transform.js').OpenPanelEvent[] = [];
    let skipped = 0;

    const rl = createInterface({
      input: createReadStream(filePath, { encoding: 'utf-8' }),
      crlfDelay: Infinity,
    });

    rl.on('line', (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const raw = JSON.parse(trimmed);
        const { event, skipped: s } = transformMixpanelEvent(raw);
        if (s || !event) { skipped++; return; }
        events.push(event);
      } catch {
        skipped++;
      }
    });

    rl.on('close', () => resolve({ events, skipped }));
    rl.on('error', reject);
  });
}

async function processMonth(month: string): Promise<void> {
  const cp = getCheckpoint();
  const monthRecord = cp.months[month];

  if (monthRecord?.status === 'done') {
    log(`Month ${month} already done (${monthRecord.eventsInserted.toLocaleString()} events). Skipping.`);
    return;
  }

  setCurrentMonth(month);
  await waitIfPausedOrLowDisk();
  if (shuttingDown) return;

  const { fromDate, toDate } = monthBounds(month);
  const tempFile = join(config.import.tempDir, `${month}.jsonl`);

  log(`\n━━━ Processing month ${month} (${fromDate} → ${toDate}) ━━━`);

  try {
    await setMonthStatus(month, 'in_progress');

    // Step 1: Download
    if (!existsSync(tempFile)) {
      await downloadMonthToFile(fromDate, toDate, tempFile);
    } else {
      log(`Reusing existing temp file ${tempFile}`);
    }

    if (shuttingDown) return;

    // Step 2: Transform
    log(`Transforming events …`);
    const { events: rawEvents, skipped } = await transformFile(tempFile);
    log(`Transformed ${rawEvents.length.toLocaleString()} events (${skipped} skipped)`);

    if (skipped > 0) {
      log(`Skipped ${skipped} malformed lines in ${month}`, 'warn');
    }

    if (rawEvents.length === 0) {
      log(`No valid events for ${month} — marking done.`);
      await setMonthStatus(month, 'done', { eventsInserted: 0, sessionsInserted: 0, skippedLines: skipped });
      unlinkSync(tempFile);
      return;
    }

    if (shuttingDown) return;

    // Step 3: Session reconstruction
    log(`Reconstructing sessions for ${rawEvents.length.toLocaleString()} events …`);
    const { events: allEvents, sessions } = reconstructSessions(rawEvents);
    log(`Sessions reconstructed: ${sessions.length.toLocaleString()} sessions, ${allEvents.length.toLocaleString()} total events (incl. start/end)`);

    if (shuttingDown) return;

    // Step 4: Insert events
    log(`Inserting events into ClickHouse …`);
    let insertedCount = 0;
    await insertEvents(allEvents, (batchCount) => {
      insertedCount += batchCount;
      trackSpeed(batchCount);
      if (insertedCount % 50_000 < config.import.batchSize) {
        log(`  ${month}: ${insertedCount.toLocaleString()} / ${allEvents.length.toLocaleString()} events inserted`);
      }
    });

    // Step 5: Insert sessions
    const sessInserted = await insertSessions(sessions);
    log(`Sessions inserted: ${sessInserted.toLocaleString()}`);

    // Step 6: Validate
    const dbCount = await countEventsForMonth(month, config.openpanel.projectId);
    if (dbCount < rawEvents.length * 0.99) {
      log(`Validation warning: ClickHouse shows ${dbCount} events but expected ≥${rawEvents.length}`, 'warn');
    } else {
      log(`Validation OK: ${dbCount.toLocaleString()} events in ClickHouse for ${month}`);
    }

    // Step 7: Checkpoint + cleanup
    await setMonthStatus(month, 'done', {
      eventsInserted: insertedCount,
      sessionsInserted: sessInserted,
      skippedLines: skipped,
      completedAt: new Date().toISOString(),
    });
    await addEventsInserted(month, insertedCount, sessInserted);

    try { await unlink(tempFile); } catch {}

    log(`Month ${month} complete: ${insertedCount.toLocaleString()} events, ${sessInserted.toLocaleString()} sessions.`);

  } catch (err) {
    const msg = (err as Error).message;
    log(`Month ${month} FAILED: ${msg}`, 'error');
    await setMonthStatus(month, 'failed', { failedReason: msg });
    // Don't delete temp file — allows retry
    throw err;
  }
}

function buildMonthList(): string[] {
  return Array.from(generateMonths(config.import.startDate, config.import.endDate));
}

const PROFILES_ONLY = process.argv.includes('--profiles-only');

async function main(): Promise<void> {
  console.log('\n╔══════════════════════════════════════════════════╗');
  console.log('║  Mixpanel → OpenPanel Migration                  ║');
  if (PROFILES_ONLY) {
  console.log('║  Mode: PROFILES ONLY                             ║');
  }
  console.log('╚══════════════════════════════════════════════════╝\n');

  setupSignalHandlers();

  // Validate required dirs
  await mkdir(config.import.tempDir, { recursive: true });

  // Start dashboard server
  startDashboardServer();

  // Load checkpoint
  const cp = await loadCheckpoint();
  log(`Checkpoint loaded. Total events inserted so far: ${cp.totalEventsInserted.toLocaleString()}`);

  // Start dashboard status flush
  startStatusFlush();

  // Start disk monitor
  const diskTimer = startDiskMonitor();

  // Initial disk snapshot
  const disk = getDiskInfo(config.import.tempDir);
  updateDisk(disk.usedGB, disk.totalGB, disk.freeGB);
  log(`Disk: ${disk.freeGB} GB free / ${disk.totalGB} GB total`);

  if (disk.freeGB < config.import.diskPauseThresholdGB + 10) {
    log(`Warning: Only ${disk.freeGB} GB free. Consider expanding disk before starting.`, 'warn');
  }

  try {
    // ── Profiles-only mode ─────────────────────────────────────────────────
    if (PROFILES_ONLY) {
      // Force re-import profiles even if previously marked done
      await saveCheckpoint({ profilesDone: false, profilesLastSessionId: null });
      setPhase('profiles');
      await importProfiles();
      if (!shuttingDown) {
        setPhase('done');
        log('Profile import complete.');
      }
      return;
    }

    // ── Phase 1: Profiles ──────────────────────────────────────────────────
    setPhase('profiles');
    await importProfiles();
    if (shuttingDown) return;

    // ── Phase 2: Events ───────────────────────────────────────────────────
    setPhase('events');
    const months = buildMonthList();
    log(`Migration plan: ${months.length} months from ${months[months.length - 1]} to ${months[0]}`);

    const cpMonths = getCheckpoint().months;
    const done = Object.values(cpMonths).filter(m => m.status === 'done').length;
    const failed = Object.values(cpMonths).filter(m => m.status === 'failed').length;
    setMonthCounts(done, months.length, failed);

    for (const month of months) {
      if (shuttingDown) break;

      // Check pause flag or disk before each month
      await waitIfPausedOrLowDisk();
      if (shuttingDown) break;

      setPhase('events');

      try {
        await processMonth(month);
      } catch {
        log(`Skipping ${month} after failure. Will continue with next month.`, 'error');
      }

      // Update month counts
      const latestCp = getCheckpoint();
      const doneNow = Object.values(latestCp.months).filter(m => m.status === 'done').length;
      const failedNow = Object.values(latestCp.months).filter(m => m.status === 'failed').length;
      setMonthCounts(doneNow, months.length, failedNow);

      await flushStatus();
    }

    if (!shuttingDown) {
      setPhase('done');
      const finalCp = getCheckpoint();
      log(`\n✓ Migration complete!`);
      log(`  Total events inserted: ${finalCp.totalEventsInserted.toLocaleString()}`);
      log(`  Total sessions:        ${finalCp.totalSessionsInserted.toLocaleString()}`);
      log(`  Profiles imported:     ${finalCp.profilesTotalImported.toLocaleString()}`);
      const failedMonths = Object.entries(finalCp.months)
        .filter(([, v]) => v.status === 'failed')
        .map(([k]) => k);
      if (failedMonths.length > 0) {
        log(`  Failed months (re-run to retry): ${failedMonths.join(', ')}`, 'warn');
      }
      await flushStatus();
    }

  } finally {
    clearInterval(diskTimer);
    stopStatusFlush();
    await flushStatus();
    await closeClickHouseClient();
  }
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
