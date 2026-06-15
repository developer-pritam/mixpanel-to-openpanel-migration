import { randomUUID } from 'crypto';
import { config } from './config.js';

export interface OpenPanelEvent {
  id: string;
  device_id: string;
  profile_id: string;
  session_id: string;
  project_id: string;
  name: string;
  created_at: string;
  path: string;
  origin: string;
  referrer: string;
  referrer_name: string;
  referrer_type: string;
  duration: number;
  properties: Record<string, string | number | boolean | null>;
  country: string;
  city: string;
  region: string;
  longitude: number | null;
  latitude: number | null;
  os: string;
  os_version: string;
  browser: string;
  browser_version: string;
  device: string;
  brand: string;
  model: string;
  sdk_name: string;
  sdk_version: string;
  imported_at: string;
}

const IMPORTED_AT = new Date().toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '');

function toClickHouseDate(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000);
  return d.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '');
}

function normalizeDevice(raw: string | undefined): string {
  if (!raw) return 'desktop';
  const lower = raw.toLowerCase();
  if (lower.includes('ipad') || lower.includes('tablet')) return 'tablet';
  if (
    lower.includes('iphone') ||
    lower.includes('android') ||
    lower.includes('mobile') ||
    lower.includes('phone')
  )
    return 'mobile';
  return 'desktop';
}

function parseMixpanelUrl(rawUrl: string | undefined): {
  path: string;
  origin: string;
  query: Record<string, string> | null;
} {
  if (!rawUrl) return { path: '', origin: '', query: null };
  try {
    const u = new URL(rawUrl);
    const query: Record<string, string> = {};
    u.searchParams.forEach((v, k) => { query[k] = v; });
    return {
      path: u.pathname || '/',
      origin: u.origin,
      query: Object.keys(query).length > 0 ? query : null,
    };
  } catch {
    return { path: rawUrl.slice(0, 2048), origin: '', query: null };
  }
}

function flattenObject(
  obj: Record<string, unknown>,
  prefix = ''
): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v === null || v === undefined) {
      out[key] = null;
    } else if (typeof v === 'object' && !Array.isArray(v)) {
      Object.assign(out, flattenObject(v as Record<string, unknown>, key));
    } else if (Array.isArray(v)) {
      out[key] = JSON.stringify(v);
    } else {
      out[key] = v as string | number | boolean;
    }
  }
  return out;
}

// Reserved Mixpanel system properties to skip or handle specially
const SKIP_PROPS = new Set([
  '$distinct_id', 'time', '$time', 'mp_processing_time_ms',
  '$insert_id', '$current_url', 'mp_country_code', 'mp_city', 'mp_region',
  '$browser', '$browser_version', '$os', '$device', '$referrer',
  '$referring_domain', '$screen_height', '$screen_width',
  '$lib', '$lib_version', '$search_engine',
  'mp_lib', 'mp_keyword',
]);

export interface TransformResult {
  event: OpenPanelEvent | null;
  skipped: boolean;
  reason?: string;
}

export function transformMixpanelEvent(raw: unknown): TransformResult {
  if (!raw || typeof raw !== 'object') return { event: null, skipped: true, reason: 'not object' };

  const mp = raw as Record<string, unknown>;
  const eventName = mp['event'];
  const props = mp['properties'];

  if (!eventName || typeof eventName !== 'string') return { event: null, skipped: true, reason: 'no event name' };
  if (!props || typeof props !== 'object') return { event: null, skipped: true, reason: 'no properties' };

  const p = props as Record<string, unknown>;

  const distinctId = String(p['$distinct_id'] || p['distinct_id'] || p['$device_id'] || '');
  if (!distinctId) return { event: null, skipped: true, reason: 'no distinct_id' };

  const timeRaw = p['time'] ?? p['$time'];
  const timeUnix = typeof timeRaw === 'number' ? timeRaw : parseInt(String(timeRaw ?? '0'), 10);
  if (!timeUnix) return { event: null, skipped: true, reason: 'no timestamp' };

  const { path, origin, query } = parseMixpanelUrl(p['$current_url'] as string | undefined);

  const referrerRaw = p['$referrer'] as string | undefined;
  const referringDomain = p['$referring_domain'] as string | undefined;

  // Build properties (exclude system props)
  const extraProps: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(p)) {
    if (SKIP_PROPS.has(k)) continue;
    const cleanKey = k.startsWith('$') ? k.slice(1) : k;
    if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
      Object.assign(extraProps, flattenObject(v as Record<string, unknown>, cleanKey));
    } else if (Array.isArray(v)) {
      extraProps[cleanKey] = JSON.stringify(v);
    } else {
      extraProps[cleanKey] = v as string | number | boolean | null;
    }
  }

  if (query) extraProps['__query'] = query as unknown as string;
  const screen = p['$screen_width'] && p['$screen_height']
    ? `${p['$screen_width']}x${p['$screen_height']}`
    : '';
  if (screen) extraProps['__screen'] = screen;

  const event: OpenPanelEvent = {
    id: randomUUID(),
    device_id: distinctId,
    profile_id: distinctId,
    session_id: '',
    project_id: config.openpanel.projectId,
    name: eventName,
    created_at: toClickHouseDate(timeUnix),
    path,
    origin,
    referrer: referrerRaw && !referrerRaw.startsWith('$direct') ? referrerRaw : '',
    referrer_name: referringDomain || '',
    referrer_type: referringDomain ? 'unknown' : '',
    duration: 0,
    properties: extraProps,
    country: String(p['mp_country_code'] ?? ''),
    city: String(p['mp_city'] ?? ''),
    region: String(p['mp_region'] ?? ''),
    longitude: null,
    latitude: null,
    os: String(p['$os'] ?? ''),
    os_version: '',
    browser: String(p['$browser'] ?? ''),
    browser_version: String(p['$browser_version'] ?? ''),
    device: normalizeDevice(p['$device'] as string | undefined),
    brand: '',
    model: '',
    sdk_name: 'mixpanel-import',
    sdk_version: '1.0.0',
    imported_at: IMPORTED_AT,
  };

  return { event, skipped: false };
}
