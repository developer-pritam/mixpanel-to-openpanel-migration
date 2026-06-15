import { randomUUID } from 'crypto';
import type { OpenPanelEvent } from './transform.js';

const SESSION_TIMEOUT_MS = 30 * 60 * 1000;

export interface SessionAggregate {
  id: string;
  profile_id: string;
  device_id: string;
  project_id: string;
  event_count: number;
  screen_view_count: number;
  screen_views: string[];
  entry_path: string;
  entry_origin: string;
  exit_path: string;
  exit_origin: string;
  created_at: string;
  ended_at: string;
  duration: number;
  referrer: string;
  referrer_name: string;
  referrer_type: string;
  os: string;
  os_version: string;
  browser: string;
  browser_version: string;
  device: string;
  brand: string;
  model: string;
  country: string;
  region: string;
  city: string;
  longitude: number | null;
  latitude: number | null;
  utm_source: string;
  utm_medium: string;
  utm_campaign: string;
  utm_content: string;
  utm_term: string;
  is_bounce: boolean;
  revenue: number;
  sign: 1;
  version: number;
  properties: Record<string, string>;
}

interface SessionState {
  sessionId: string;
  firstEvent: OpenPanelEvent;
  lastEvent: OpenPanelEvent;
  eventCount: number;
  screenViewCount: number;
  screenViews: Set<string>;
  revenue: number;
}

function dateMs(e: OpenPanelEvent): number {
  // created_at is "YYYY-MM-DD HH:MM:SS" → parse as UTC
  return new Date(e.created_at.replace(' ', 'T') + 'Z').getTime();
}

function extractUtm(e: OpenPanelEvent): {
  utm_source: string; utm_medium: string; utm_campaign: string;
  utm_content: string; utm_term: string;
} {
  const q = (e.properties['__query'] as unknown as Record<string, string>) ?? {};
  return {
    utm_source: String(q['utm_source'] || ''),
    utm_medium: String(q['utm_medium'] || ''),
    utm_campaign: String(q['utm_campaign'] || ''),
    utm_content: String(q['utm_content'] || ''),
    utm_term: String(q['utm_term'] || ''),
  };
}

function makeSessionEnd(session: SessionState): OpenPanelEvent {
  const firstMs = dateMs(session.firstEvent);
  const lastMs = dateMs(session.lastEvent);
  return {
    ...session.lastEvent,
    id: randomUUID(),
    name: 'session_end',
    session_id: session.sessionId,
    created_at: new Date(lastMs + 1000).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ''),
    duration: lastMs - firstMs,
  };
}

function makeSessionStart(event: OpenPanelEvent, sessionId: string): OpenPanelEvent {
  const ms = dateMs(event);
  return {
    ...event,
    id: randomUUID(),
    name: 'session_start',
    session_id: sessionId,
    created_at: new Date(ms - 1000).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ''),
    duration: 0,
  };
}

function buildAggregate(session: SessionState): SessionAggregate {
  const first = session.firstEvent;
  const last = session.lastEvent;
  const utms = extractUtm(first);
  const revenue = typeof first.properties['revenue'] === 'number' ? session.revenue : 0;

  return {
    id: session.sessionId,
    profile_id: first.profile_id,
    device_id: first.device_id,
    project_id: first.project_id,
    event_count: session.eventCount,
    screen_view_count: session.screenViewCount,
    screen_views: Array.from(session.screenViews),
    entry_path: first.path,
    entry_origin: first.origin,
    exit_path: last.path,
    exit_origin: last.origin,
    created_at: first.created_at,
    ended_at: last.created_at,
    duration: dateMs(last) - dateMs(first),
    referrer: first.referrer,
    referrer_name: first.referrer_name,
    referrer_type: first.referrer_type,
    os: first.os,
    os_version: first.os_version,
    browser: first.browser,
    browser_version: first.browser_version,
    device: first.device,
    brand: first.brand,
    model: first.model,
    country: first.country,
    region: first.region,
    city: first.city,
    longitude: first.longitude,
    latitude: first.latitude,
    ...utms,
    is_bounce: session.eventCount === 1,
    revenue,
    sign: 1,
    version: Date.now(),
    properties: {},
  };
}

export interface ReconstructResult {
  events: OpenPanelEvent[];
  sessions: SessionAggregate[];
}

/**
 * Takes a flat array of events (for one month), reconstructs sessions,
 * and returns the augmented event list (with session_start/end injected)
 * plus session aggregate rows.
 */
export function reconstructSessions(rawEvents: OpenPanelEvent[]): ReconstructResult {
  // Sort by device_id then created_at
  const sorted = [...rawEvents].sort((a, b) => {
    const dc = a.device_id.localeCompare(b.device_id);
    if (dc !== 0) return dc;
    return dateMs(a) - dateMs(b);
  });

  const activeSessions = new Map<string, SessionState>();
  const allEvents: OpenPanelEvent[] = [];
  const sessionAggregates: SessionAggregate[] = [];

  for (const event of sorted) {
    const deviceKey = event.device_id;
    const eventMs = dateMs(event);
    const existing = activeSessions.get(deviceKey);

    let session: SessionState;

    if (!existing) {
      const sessionId = randomUUID();
      session = {
        sessionId,
        firstEvent: event,
        lastEvent: event,
        eventCount: 1,
        screenViewCount: event.name === 'screen_view' ? 1 : 0,
        screenViews: new Set(event.name === 'screen_view' ? [event.path] : []),
        revenue: typeof event.properties['revenue'] === 'number' ? (event.properties['revenue'] as number) : 0,
      };
      activeSessions.set(deviceKey, session);
      allEvents.push(makeSessionStart(event, sessionId));
    } else {
      const lastMs = dateMs(existing.lastEvent);
      if (eventMs - lastMs > SESSION_TIMEOUT_MS) {
        // Close existing session
        allEvents.push(makeSessionEnd(existing));
        sessionAggregates.push(buildAggregate(existing));

        // Start new session
        const sessionId = randomUUID();
        session = {
          sessionId,
          firstEvent: event,
          lastEvent: event,
          eventCount: 1,
          screenViewCount: event.name === 'screen_view' ? 1 : 0,
          screenViews: new Set(event.name === 'screen_view' ? [event.path] : []),
          revenue: typeof event.properties['revenue'] === 'number' ? (event.properties['revenue'] as number) : 0,
        };
        activeSessions.set(deviceKey, session);
        allEvents.push(makeSessionStart(event, sessionId));
      } else {
        session = existing;
        session.lastEvent = event;
        session.eventCount++;
        if (event.name === 'screen_view') {
          session.screenViewCount++;
          session.screenViews.add(event.path);
        }
        if (typeof event.properties['revenue'] === 'number') {
          session.revenue += event.properties['revenue'] as number;
        }
      }
    }

    // Attach session_id to the event
    allEvents.push({ ...event, session_id: session.sessionId });
  }

  // Close all open sessions
  for (const session of activeSessions.values()) {
    allEvents.push(makeSessionEnd(session));
    sessionAggregates.push(buildAggregate(session));
  }

  return { events: allEvents, sessions: sessionAggregates };
}
