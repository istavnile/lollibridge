import { Router } from 'express';
import type { Request, Response } from 'express';
import { validateAccessToken, getSession, updateCameras } from './store.ts';
import { listCameras, buildRtspUrl } from './lollipop.ts';
import type { Camera } from './lollipop.ts';

export const smarthomeRouter = Router();

const GO2RTC_API = process.env.GO2RTC_API ?? 'http://go2rtc:1984';
const GO2RTC_PUBLIC_URL = process.env.GO2RTC_PUBLIC_URL ?? '';
const BRIDGE_PUBLIC_URL = process.env.BRIDGE_PUBLIC_URL ?? '';

// Public RTSP access — overrides the LAN IP from the Lollipop API.
// Set to your home's public IP or a DDNS hostname when running on a VPS.
const CAMERA_PUBLIC_HOST = process.env.CAMERA_PUBLIC_HOST ?? '';
const CAMERA_RTSP_PORT = parseInt(process.env.CAMERA_RTSP_PORT ?? '554', 10);

function extractUserId(req: Request): string | null {
  const auth = req.headers['authorization'] ?? '';
  if (!auth.startsWith('Bearer ')) return null;
  return validateAccessToken(auth.slice(7));
}

smarthomeRouter.post('/', async (req: Request, res: Response) => {
  const userId = extractUserId(req);
  if (!userId) return res.status(401).json({ error: 'unauthorized' });

  const session = getSession(userId);
  if (!session) return res.status(401).json({ error: 'no_session' });

  const body = req.body as { requestId: string; inputs: Array<{ intent: string; payload?: unknown }> };
  const { requestId, inputs } = body;

  // Handle multiple intents in one request (Google batches them)
  const results = await Promise.all((inputs ?? []).map(i => dispatch(i, session, userId)));

  // Google expects the payload to be a single object when there's one intent
  res.json({ requestId, payload: results.length === 1 ? results[0] : { commands: results } });
});

async function dispatch(input: { intent: string; payload?: unknown }, session: ReturnType<typeof getSession> & object, userId: string): Promise<unknown> {
  switch (input.intent) {
    case 'action.devices.SYNC':
      return syncHandler(session);
    case 'action.devices.QUERY':
      return queryHandler((input.payload as { devices: Array<{ id: string }> })?.devices ?? [], session);
    case 'action.devices.EXECUTE':
      return executeHandler((input.payload as { commands: unknown[] })?.commands ?? [], session, userId);
    case 'action.devices.DISCONNECT':
      return {};
    default:
      return { errorCode: 'notSupported' };
  }
}

function toDevice(camera: Camera) {
  return {
    id: camera.id,
    type: 'action.devices.types.CAMERA',
    traits: ['action.devices.traits.CameraStream'],
    name: {
      name: camera.name,
      defaultNames: [camera.name],
      nicknames: [camera.name],
    },
    willReportState: false,
    attributes: {
      cameraStreamSupportedProtocols: ['hls'],
      cameraStreamNeedAuthToken: false,
      cameraStreamNeedDrmEncryption: false,
    },
    deviceInfo: {
      manufacturer: 'Lollipop',
      model: 'Baby Monitor',
      hwVersion: '1.0',
      swVersion: '1.0',
    },
  };
}

function syncHandler(session: NonNullable<ReturnType<typeof getSession>>) {
  return {
    agentUserId: 'lollipop-bridge-user',
    devices: session.cameras.map(toDevice),
  };
}

async function queryHandler(
  devices: Array<{ id: string }>,
  session: NonNullable<ReturnType<typeof getSession>>,
) {
  const states: Record<string, unknown> = {};
  for (const d of devices) {
    const cam = session.cameras.find(c => c.id === d.id);
    states[d.id] = cam ? { online: cam.online, status: 'SUCCESS' } : { online: false, status: 'ERROR', errorCode: 'deviceNotFound' };
  }
  return { devices: states };
}

async function executeHandler(
  commands: unknown[],
  session: NonNullable<ReturnType<typeof getSession>>,
  userId: string,
) {
  const results: unknown[] = [];

  for (const command of commands as Array<{ devices: Array<{ id: string }>; execution: Array<{ command: string }> }>) {
    for (const execution of command.execution ?? []) {
      if (execution.command !== 'action.devices.commands.GetCameraStream') continue;

      for (const device of command.devices ?? []) {
        const cam = session.cameras.find(c => c.id === device.id);
        if (!cam) {
          results.push({ ids: [device.id], status: 'ERROR', errorCode: 'deviceNotFound' });
          continue;
        }

        try {
          const streamUrl = await ensureStream(cam, session, userId);
          results.push({
            ids: [device.id],
            status: 'SUCCESS',
            states: {
              online: true,
              cameraStreamAccessUrl: streamUrl,
              cameraStreamProtocol: 'hls',
            },
          });
        } catch (err) {
          console.error(`[smarthome] Stream error for ${cam.name}:`, err);
          results.push({ ids: [device.id], status: 'ERROR', errorCode: 'resourceUnavailable' });
        }
      }
    }
  }

  return { commands: results };
}

/**
 * Register the camera stream in go2rtc (if not already) and return
 * the publicly accessible HLS playlist URL.
 */
async function ensureStream(
  camera: Camera,
  session: NonNullable<ReturnType<typeof getSession>>,
  userId: string,
): Promise<string> {
  const streamName = `lollipop_${camera.id}`;

  // Determine RTSP host: public host (port-forwarded) or LAN IP
  const host = CAMERA_PUBLIC_HOST || camera.ip;
  const port = CAMERA_PUBLIC_HOST ? CAMERA_RTSP_PORT : 554;
  const rtspUrl = buildRtspUrl(camera, host, port);

  // Register the stream in go2rtc via its REST API.
  // go2rtc accepts: PUT /api/streams?src=<url>&name=<name>
  const addRes = await fetch(
    `${GO2RTC_API}/api/streams?src=${encodeURIComponent(rtspUrl)}&name=${encodeURIComponent(streamName)}`,
    { method: 'PUT' }
  );
  if (!addRes.ok && addRes.status !== 409) {
    console.error(`[go2rtc] Failed to register stream: ${addRes.status}`);
  }

  // Return the HLS playlist URL (served from go2rtc directly or proxied through bridge)
  if (GO2RTC_PUBLIC_URL) {
    return `${GO2RTC_PUBLIC_URL}/api/stream.m3u8?src=${streamName}`;
  }
  // Fallback: proxy via the bridge
  return `${BRIDGE_PUBLIC_URL}/hls/${streamName}/index.m3u8`;
}

/**
 * Refresh camera list for all sessions (called periodically by the main loop).
 * This keeps the device list in sync if cameras are added/removed.
 */
export async function refreshAllSessions(): Promise<void> {
  const { getAllSessions } = await import('./store.ts');
  for (const s of getAllSessions()) {
    try {
      const cameras = await listCameras(s.lollipopToken, s.installationId);
      updateCameras(s.userId, cameras);
    } catch (err) {
      console.error(`[refresh] Session ${s.userId}:`, err);
    }
  }
}
