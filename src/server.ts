/**
 * Dashboard HTTP server.
 * Serves the monitoring UI and a JSON status API.
 * Run standalone: npx tsx src/server.ts
 * Or it's auto-started by migrate.ts.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'http';
import { readFile, writeFile } from 'fs/promises';
import { existsSync } from 'fs';
import { resolve } from 'path';
import { config } from './config.js';

const DASHBOARD_HTML = resolve(process.cwd(), 'dashboard/index.html');
const STATUS_FILE = config.import.statusFile;
const PAUSE_FLAG = config.import.pauseFlagFile;

function send(res: ServerResponse, status: number, body: string, ct = 'application/json'): void {
  res.writeHead(status, {
    'Content-Type': ct,
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-cache',
  });
  res.end(body);
}

async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = req.url ?? '/';
  const method = req.method ?? 'GET';

  // Serve dashboard HTML
  if (url === '/' || url === '/index.html') {
    try {
      const html = await readFile(DASHBOARD_HTML, 'utf-8');
      send(res, 200, html, 'text/html; charset=utf-8');
    } catch {
      send(res, 200, '<h1>Dashboard loading…</h1><p>Refresh in a moment.</p>', 'text/html');
    }
    return;
  }

  // GET /api/status — live status JSON
  if (url === '/api/status' && method === 'GET') {
    try {
      const raw = await readFile(STATUS_FILE, 'utf-8');
      send(res, 200, raw);
    } catch {
      send(res, 200, JSON.stringify({ phase: 'idle', error: 'status.json not ready yet' }));
    }
    return;
  }

  // POST /api/pause
  if (url === '/api/pause' && method === 'POST') {
    try {
      await writeFile(PAUSE_FLAG, 'paused\n', 'utf-8');
      send(res, 200, JSON.stringify({ ok: true, action: 'paused' }));
    } catch (err) {
      send(res, 500, JSON.stringify({ ok: false, error: (err as Error).message }));
    }
    return;
  }

  // POST /api/resume
  if (url === '/api/resume' && method === 'POST') {
    try {
      if (existsSync(PAUSE_FLAG)) {
        const { unlinkSync } = await import('fs');
        unlinkSync(PAUSE_FLAG);
      }
      send(res, 200, JSON.stringify({ ok: true, action: 'resumed' }));
    } catch (err) {
      send(res, 500, JSON.stringify({ ok: false, error: (err as Error).message }));
    }
    return;
  }

  // CORS preflight
  if (method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST' });
    res.end();
    return;
  }

  send(res, 404, JSON.stringify({ error: 'not found' }));
}

export function startDashboardServer(port = config.dashboard.port): void {
  const server = createServer((req, res) => {
    handler(req, res).catch(err => {
      res.writeHead(500);
      res.end(JSON.stringify({ error: err.message }));
    });
  });

  server.listen(port, () => {
    console.log(`\n📊 Dashboard: http://localhost:${port}\n`);
  });
}

// Allow running standalone
if (process.argv[1] && process.argv[1].endsWith('server.ts')) {
  startDashboardServer();
}
