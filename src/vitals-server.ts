/**
 * Standalone system vitals + migration control server.
 * Run: node --import tsx/esm src/vitals-server.ts
 *  or: npm run vitals
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'http';
import { readFileSync, existsSync, writeFileSync, unlinkSync } from 'fs';
import { readFile } from 'fs/promises';
import { execSync, spawn, type ChildProcess } from 'child_process';
import { totalmem, freemem, loadavg, uptime } from 'os';
import { resolve } from 'path';

const PORT = parseInt(process.env.VITALS_PORT || '4001', 10);
const MIGRATION_DIR = resolve(process.cwd());
const STATUS_FILE = resolve(MIGRATION_DIR, 'status.json');
const PAUSE_FLAG = resolve(MIGRATION_DIR, 'PAUSE');
const DASHBOARD_HTML = resolve(MIGRATION_DIR, 'dashboard/vitals.html');

// ── CPU sampling ───────────────────────────────────────────────────────────

let cpuPercent = 0;
let _prevIdle = 0, _prevTotal = 0;

function readCpuTicks(): { idle: number; total: number } {
  try {
    const line = readFileSync('/proc/stat', 'utf-8').split('\n')[0];
    const nums = line.split(/\s+/).slice(1).map(Number);
    const idle = nums[3] + (nums[4] || 0); // idle + iowait
    const total = nums.reduce((a, b) => a + b, 0);
    return { idle, total };
  } catch { return { idle: 0, total: 1 }; }
}

// Prime the first reading
{ const t = readCpuTicks(); _prevIdle = t.idle; _prevTotal = t.total; }

setInterval(() => {
  const { idle, total } = readCpuTicks();
  const di = idle - _prevIdle, dt = total - _prevTotal;
  cpuPercent = dt > 0 ? Math.max(0, Math.min(100, Math.round((1 - di / dt) * 100))) : 0;
  _prevIdle = idle; _prevTotal = total;
}, 1000);

// ── Network sampling ───────────────────────────────────────────────────────

interface NetSample { rx: number; tx: number; ts: number }
let _netPrev: Record<string, NetSample> = {};
let netRateRx = 0, netRateTx = 0;

function readNetBytes(): Record<string, { rx: number; tx: number }> {
  try {
    const lines = readFileSync('/proc/net/dev', 'utf-8').split('\n').slice(2);
    const out: Record<string, { rx: number; tx: number }> = {};
    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 10) continue;
      const iface = parts[0].replace(':', '');
      if (iface === 'lo') continue;
      out[iface] = { rx: parseInt(parts[1]), tx: parseInt(parts[9]) };
    }
    return out;
  } catch { return {}; }
}

setInterval(() => {
  const now = Date.now();
  const cur = readNetBytes();
  let totalRx = 0, totalTx = 0;
  for (const [iface, val] of Object.entries(cur)) {
    const prev = _netPrev[iface];
    if (prev) {
      const dt = (now - prev.ts) / 1000;
      if (dt > 0) {
        totalRx += Math.max(0, val.rx - prev.rx) / dt;
        totalTx += Math.max(0, val.tx - prev.tx) / dt;
      }
    }
    _netPrev[iface] = { ...val, ts: now };
  }
  netRateRx = totalRx; netRateTx = totalTx;
}, 2000);

// ── Vitals collectors ──────────────────────────────────────────────────────

function getDiskInfo(): Array<{ mount: string; total: number; used: number; free: number; pct: number }> {
  try {
    const out = execSync('df -BG --output=target,size,used,avail,pcent 2>/dev/null', { encoding: 'utf-8' });
    return out.trim().split('\n').slice(1)
      .filter(l => !l.includes('/snap') && !l.includes('tmpfs') && !l.includes('udev'))
      .map(l => {
        const [mount, size, used, avail, pct] = l.trim().split(/\s+/);
        return {
          mount,
          total: parseInt(size),
          used: parseInt(used),
          free: parseInt(avail),
          pct: parseInt(pct),
        };
      });
  } catch { return []; }
}

function getDockerContainers(): unknown[] {
  try {
    const out = execSync(
      'docker ps -a --format \'{"id":"{{.ID}}","name":"{{.Names}}","image":"{{.Image}}","status":"{{.Status}}","state":"{{.State}}"}\'',
      { encoding: 'utf-8', timeout: 5000 }
    );
    return out.trim().split('\n').filter(Boolean).map(l => {
      try { return JSON.parse(l); } catch { return null; }
    }).filter(Boolean);
  } catch { return []; }
}

function getVitals() {
  const total = totalmem();
  const free = freemem();
  const used = total - free;
  const [l1, l5, l15] = loadavg();
  return {
    cpu: cpuPercent,
    ram: { total, used, free, pct: Math.round((used / total) * 100) },
    disk: getDiskInfo(),
    net: { rxBps: Math.round(netRateRx), txBps: Math.round(netRateTx) },
    load: { l1: l1.toFixed(2), l5: l5.toFixed(2), l15: l15.toFixed(2) },
    uptimeSeconds: Math.floor(uptime()),
  };
}

// ── Script process management ──────────────────────────────────────────────

let activeProcess: ChildProcess | null = null;
let activeScript: string | null = null;
const recentLogs: string[] = [];
const MAX_LOGS = 300;
const sseClients = new Set<ServerResponse>();

function broadcastSSE(event: string, data: unknown): void {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of sseClients) {
    try { client.write(msg); } catch { sseClients.delete(client); }
  }
}

function spawnScript(script: 'migrate' | 'profiles' | 'stop'): void {
  if (script === 'stop') {
    if (activeProcess) { activeProcess.kill('SIGTERM'); activeProcess = null; activeScript = null; }
    return;
  }
  if (activeProcess) throw new Error('A script is already running. Stop it first.');

  recentLogs.length = 0;
  activeScript = script;
  const scriptArgs = script === 'profiles' ? ['--profiles-only'] : [];

  activeProcess = spawn('node', [
    '--max-old-space-size=8192', '--import', 'tsx/esm', 'src/migrate.ts', ...scriptArgs,
  ], {
    cwd: MIGRATION_DIR,
    env: { ...process.env },
  });

  const onData = (chunk: Buffer) => {
    const lines = chunk.toString().split('\n');
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      recentLogs.push(t);
      if (recentLogs.length > MAX_LOGS) recentLogs.shift();
      broadcastSSE('log', { msg: t, ts: new Date().toISOString() });
    }
  };

  activeProcess.stdout?.on('data', onData);
  activeProcess.stderr?.on('data', onData);

  activeProcess.on('exit', (code) => {
    const msg = `Process "${activeScript}" exited with code ${code}`;
    recentLogs.push(msg);
    broadcastSSE('exit', { msg, code });
    activeProcess = null;
    activeScript = null;
  });

  broadcastSSE('started', { script });
}

// ── HTTP server ────────────────────────────────────────────────────────────

function send(res: ServerResponse, status: number, body: unknown, ct = 'application/json'): void {
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': ct, 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-cache' });
  res.end(data);
}

async function readBody(req: IncomingMessage): Promise<string> {
  return new Promise(resolve => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => resolve(body));
  });
}

async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = req.url ?? '/';
  const method = req.method ?? 'GET';

  if (method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST' });
    res.end(); return;
  }

  // Dashboard HTML
  if (url === '/' || url === '/index.html') {
    try {
      const html = await readFile(DASHBOARD_HTML, 'utf-8');
      send(res, 200, html, 'text/html; charset=utf-8');
    } catch {
      send(res, 503, '<h2>vitals.html not found</h2>', 'text/html');
    }
    return;
  }

  // Vitals JSON
  if (url === '/api/vitals') {
    send(res, 200, getVitals()); return;
  }

  // Docker containers
  if (url === '/api/docker') {
    send(res, 200, getDockerContainers()); return;
  }

  // Migration status
  if (url === '/api/migration') {
    try {
      const raw = await readFile(STATUS_FILE, 'utf-8');
      send(res, 200, JSON.parse(raw));
    } catch {
      send(res, 200, { phase: 'idle', running: !!activeProcess });
    }
    return;
  }

  // Script state
  if (url === '/api/script') {
    send(res, 200, { running: !!activeProcess, script: activeScript, logs: recentLogs.slice(-50) });
    return;
  }

  // SSE log stream
  if (url === '/api/logs') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    });
    // Send recent logs immediately
    for (const msg of recentLogs.slice(-50)) {
      res.write(`event: log\ndata: ${JSON.stringify({ msg, ts: new Date().toISOString() })}\n\n`);
    }
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  // POST /api/script/run
  if (url === '/api/script/run' && method === 'POST') {
    try {
      const body = JSON.parse(await readBody(req));
      spawnScript(body.script);
      send(res, 200, { ok: true, script: body.script });
    } catch (e) {
      send(res, 400, { ok: false, error: (e as Error).message });
    }
    return;
  }

  // POST /api/script/stop
  if (url === '/api/script/stop' && method === 'POST') {
    spawnScript('stop');
    send(res, 200, { ok: true }); return;
  }

  // POST /api/script/pause
  if (url === '/api/script/pause' && method === 'POST') {
    writeFileSync(PAUSE_FLAG, 'paused\n');
    send(res, 200, { ok: true }); return;
  }

  // POST /api/script/resume
  if (url === '/api/script/resume' && method === 'POST') {
    if (existsSync(PAUSE_FLAG)) unlinkSync(PAUSE_FLAG);
    send(res, 200, { ok: true }); return;
  }

  send(res, 404, { error: 'not found' });
}

const server = createServer((req, res) => {
  handler(req, res).catch(err => {
    res.writeHead(500);
    res.end(JSON.stringify({ error: (err as Error).message }));
  });
});

server.listen(PORT, () => {
  console.log(`\n🖥  Vitals dashboard: http://localhost:${PORT}\n`);
});
