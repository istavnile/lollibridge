import crypto from 'crypto';

const API_BASE = 'https://parse-api.lollipop.camera/parse';
const APPLICATION_ID = 'WVxA1yrfGc8Jx9xNLyb0dX9005CI7cIThUFPSglD';
// Constant used in RTSP and MQTT credential derivation (literal UTF-8 string, not hex)
const AUTH_CONSTANT = '6A09E667BB67AE853C6EF372';

function md5(str: string): string {
  return crypto.createHash('md5').update(str, 'utf8').digest('hex');
}

function makeHeaders(sessionToken?: string, installationId?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Accept': 'application/json',
    'Content-Type': 'application/json; charset=utf-8',
    'X-Parse-Application-Id': APPLICATION_ID,
    'X-Requested-With': 'android',
    'X-Parse-Installation-Id': installationId ?? crypto.randomUUID(),
  };
  if (sessionToken) headers['X-Parse-Session-Token'] = sessionToken;
  return headers;
}

export interface Camera {
  id: string;       // Parse objectId
  cameraId: string; // pairing ID (hash_mac) — used in RTSP/MQTT formulas
  name: string;
  ip: string;       // LAN IP from internal_live_url
  online: boolean;
}

export async function login(email: string, password: string, installationId: string): Promise<string> {
  const res = await fetch(`${API_BASE}/functions/loginV2`, {
    method: 'POST',
    headers: makeHeaders(undefined, installationId),
    body: JSON.stringify({ username: email.toLowerCase(), password, deviceType: 'android' }),
  });
  const data = await res.json() as { result?: { sessionToken?: string; timestamp?: number }; error?: string };
  if (!res.ok || !data.result?.sessionToken) {
    if (data.result?.timestamp) throw new Error('OTP_REQUIRED');
    throw new Error(`Login failed: ${data.error ?? res.status}`);
  }
  return data.result.sessionToken;
}

export async function listCameras(sessionToken: string, installationId: string): Promise<Camera[]> {
  const all: Camera[] = [];
  for (let skip = 0; ; skip += 100) {
    const params = new URLSearchParams({ limit: '100', skip: String(skip), order: 'objectId', include: 'cam_setting' });
    const res = await fetch(`${API_BASE}/classes/camera?${params}`, {
      headers: makeHeaders(sessionToken, installationId),
    });
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) throw new Error('INVALID_SESSION');
      throw new Error(`Camera list failed: ${res.status}`);
    }
    const data = await res.json() as { results?: Record<string, unknown>[] };
    const results = data.results ?? [];
    for (const r of results) {
      const ip = extractHost(r['internal_live_url'] as string | undefined);
      if (!ip) continue;
      all.push({
        id: r['objectId'] as string,
        cameraId: (r['hash_mac'] as string | undefined) ?? r['objectId'] as string,
        name: ((r['cam_setting'] as Record<string, unknown> | undefined)?.['name'] as string | undefined) ?? r['objectId'] as string,
        ip,
        online: (r['camera_status'] as Record<string, unknown> | undefined)?.['status'] === 'online',
      });
    }
    if (results.length < 100) break;
  }
  return all;
}

function extractHost(url: string | undefined): string {
  if (!url) return '';
  try { return new URL(url).hostname; } catch { return url; }
}

/**
 * Build an authenticated RTSP URL for the camera.
 * host can be the LAN IP or a public host (when port-forwarded).
 */
export function buildRtspUrl(camera: Camera, host: string, port = 554, rtspUser = 'homebridge'): string {
  const password = md5(`${rtspUser}:${camera.cameraId}:${AUTH_CONSTANT}`);
  const pathHash = md5(camera.cameraId);
  return `rtsp://${encodeURIComponent(rtspUser)}:${password}@${host}:${port}/live/${pathHash}/ch00_0`;
}
