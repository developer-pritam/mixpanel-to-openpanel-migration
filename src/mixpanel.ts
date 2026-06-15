import { createWriteStream, existsSync } from 'fs';
import { mkdir, stat } from 'fs/promises';
import { dirname } from 'path';
import { config } from './config.js';
import { log } from './status.js';
import { sleep } from './disk.js';

// Service account: username:secret  — Legacy: :apiSecret
const BASE_AUTH = config.mixpanel.serviceAccount
  ? Buffer.from(`${config.mixpanel.serviceAccount}:${config.mixpanel.serviceSecret}`).toString('base64')
  : Buffer.from(`:${config.mixpanel.apiSecret}`).toString('base64');
const EXPORT_URL = 'https://data.mixpanel.com/api/2.0/export';
const ENGAGE_URL = 'https://mixpanel.com/api/2.0/engage';

// ── Retry wrapper ──────────────────────────────────────────────────────────

async function fetchWithRetry(
  url: string,
  opts: RequestInit,
  retries = 6
): Promise<Response> {
  let lastErr: Error | null = null;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const res = await fetch(url, opts);
      if (res.status === 429) {
        const delay = Math.min(60_000, 2 ** attempt * 2000);
        log(`Mixpanel rate-limit (429). Waiting ${delay / 1000}s before retry ${attempt + 1}/${retries}`, 'warn');
        await sleep(delay);
        continue;
      }
      if (res.status >= 500) {
        const delay = 2 ** attempt * 1000;
        log(`Mixpanel ${res.status} error. Retrying in ${delay / 1000}s (attempt ${attempt + 1}/${retries})`, 'warn');
        await sleep(delay);
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err as Error;
      const delay = Math.min(30_000, 2 ** attempt * 1000);
      log(`Mixpanel network error: ${lastErr.message}. Retry in ${delay / 1000}s`, 'warn');
      await sleep(delay);
    }
  }
  throw lastErr ?? new Error('Mixpanel fetch failed after retries');
}

// ── Raw event export ───────────────────────────────────────────────────────

/**
 * Downloads all events for a date range and streams them to a JSONL file.
 * Returns the number of lines written.
 */
export async function downloadMonthToFile(
  fromDate: string,
  toDate: string,
  destFile: string
): Promise<number> {
  await mkdir(dirname(destFile), { recursive: true });

  const params = new URLSearchParams({
    project_id: config.mixpanel.projectId,
    from_date: fromDate,
    to_date: toDate,
  });

  const url = `${EXPORT_URL}?${params.toString()}`;
  log(`Downloading Mixpanel events ${fromDate} → ${toDate} …`);

  const res = await fetchWithRetry(url, {
    headers: { Authorization: `Basic ${BASE_AUTH}` },
    signal: AbortSignal.timeout(config.mixpanel.timeoutMs),
  });

  if (!res.ok) {
    throw new Error(`Mixpanel export failed: HTTP ${res.status} — ${await res.text()}`);
  }

  if (!res.body) throw new Error('No response body from Mixpanel export');

  const writer = createWriteStream(destFile, { encoding: 'utf-8' });
  let lineCount = 0;
  let buffer = '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      writer.write(trimmed + '\n');
      lineCount++;
    }
  }

  if (buffer.trim()) {
    writer.write(buffer.trim() + '\n');
    lineCount++;
  }

  await new Promise<void>((resolve, reject) => {
    writer.end((err: Error | null | undefined) => (err ? reject(err) : resolve()));
  });

  const fileStat = await stat(destFile);
  log(`Downloaded ${lineCount.toLocaleString()} events → ${destFile} (${(fileStat.size / 1e6).toFixed(1)} MB)`);
  return lineCount;
}

// ── People / Profile export ────────────────────────────────────────────────

export interface MixpanelProfile {
  $distinct_id: string;
  $properties: Record<string, unknown>;
}

export interface EngagePage {
  results: MixpanelProfile[];
  session_id: string;
  page: number;
  total: number;
}

/**
 * Fetches one page of Mixpanel People profiles.
 * Pass sessionId = undefined for the first page, or the previous session_id for subsequent pages.
 */
export async function fetchProfilePage(
  sessionId?: string | null,
  page = 0
): Promise<EngagePage> {
  const body: Record<string, unknown> = { page };
  if (sessionId) body.session_id = sessionId;

  const res = await fetchWithRetry(ENGAGE_URL, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${BASE_AUTH}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      project_id: config.mixpanel.projectId,
      page: String(page),
      ...(sessionId ? { session_id: sessionId } : {}),
    }).toString(),
  });

  if (!res.ok) {
    throw new Error(`Mixpanel engage failed: HTTP ${res.status} — ${await res.text()}`);
  }

  return res.json() as Promise<EngagePage>;
}

/**
 * Generates all months (YYYY-MM) from endDate down to startDate, inclusive.
 */
export function* generateMonths(startDate: string, endDate: string): Generator<string> {
  const start = new Date(startDate + '-01');
  const end = new Date(endDate);

  // start from end month, work backwards
  const cur = new Date(end.getFullYear(), end.getMonth(), 1);

  while (cur >= start) {
    const y = cur.getFullYear();
    const m = String(cur.getMonth() + 1).padStart(2, '0');
    yield `${y}-${m}`;
    cur.setMonth(cur.getMonth() - 1);
  }
}

/**
 * Given a month string "YYYY-MM", returns the first and last day as YYYY-MM-DD.
 */
export function monthBounds(month: string): { fromDate: string; toDate: string } {
  const [y, m] = month.split('-').map(Number);
  const from = `${month}-01`;
  const lastDay = new Date(y, m, 0).getDate();
  const to = `${month}-${String(lastDay).padStart(2, '0')}`;
  return { fromDate: from, toDate: to };
}
