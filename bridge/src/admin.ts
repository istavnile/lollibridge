import { Router } from 'express';
import type { Request, Response } from 'express';
import { getAllSessions, updateCameras } from './store.ts';
import { buildRtspUrl, listCameras } from './lollipop.ts';

export const adminRouter = Router();

const GO2RTC_API = process.env.GO2RTC_API ?? 'http://go2rtc:1984';
const BRIDGE_PUBLIC_URL = (process.env.BRIDGE_PUBLIC_URL ?? '').replace(/\/$/, '');
const GO2RTC_PUBLIC_URL = (process.env.GO2RTC_PUBLIC_URL ?? '').replace(/\/$/, '');

// ── JSON status API (polled by the UI) ───────────────────────────────────────

adminRouter.get('/api/status', async (_req: Request, res: Response) => {
  const [go2rtcOk, go2rtcStreams] = await checkGo2rtc();
  const sessions = getAllSessions();
  const CAMERA_PUBLIC_HOST = process.env.CAMERA_PUBLIC_HOST ?? '';
  const CAMERA_RTSP_PORT   = parseInt(process.env.CAMERA_RTSP_PORT ?? '554', 10);

  const cameras = sessions.flatMap(s =>
    s.cameras.map(c => {
      const host = CAMERA_PUBLIC_HOST || c.ip;
      const port = CAMERA_PUBLIC_HOST ? CAMERA_RTSP_PORT : 554;
      const rtspFull = buildRtspUrl(c, host, port);
      return {
        id: c.id,
        name: c.name,
        online: c.online,
        ip: c.ip,
        publicHost: host,
        rtspPort: port,
        rtspUrl: maskRtspPassword(rtspFull),
        streamRegistered: go2rtcStreams.includes(`lollipop_${c.id}`),
        hlsUrl: hlsUrlForCamera(c.id),
      };
    })
  );

  res.json({
    bridge: { ok: true, version: '1.0.0', publicUrl: BRIDGE_PUBLIC_URL },
    go2rtc: { ok: go2rtcOk, streams: go2rtcStreams },
    cameras,
    googleHome: {
      webhookUrl: `${BRIDGE_PUBLIC_URL}/smarthome`,
      authorizeUrl: `${BRIDGE_PUBLIC_URL}/oauth/authorize`,
      tokenUrl: `${BRIDGE_PUBLIC_URL}/oauth/token`,
    },
  });
});

function maskRtspPassword(url: string): string {
  try {
    const u = new URL(url);
    const pass = u.password;
    u.password = pass.slice(0, 4) + '••••••••••••';
    return u.toString();
  } catch { return url; }
}

// ── POST /api/discover — re-fetch cameras from Lollipop cloud ────────────────

adminRouter.post('/api/discover', async (_req: Request, res: Response) => {
  const sessions = getAllSessions();
  if (!sessions.length) return res.status(400).json({ error: 'No hay sesiones activas. Vinculá tu cuenta desde Google Home primero.' });

  const results: Array<{ userId: string; cameras: number; error?: string }> = [];
  for (const s of sessions) {
    try {
      const cameras = await listCameras(s.lollipopToken, s.installationId);
      updateCameras(s.userId, cameras);
      results.push({ userId: s.userId, cameras: cameras.length });
    } catch (err: unknown) {
      results.push({ userId: s.userId, cameras: 0, error: String(err) });
    }
  }
  res.json({ ok: true, results });
});

// ── POST /api/probe/:cameraId — test RTSP → go2rtc connectivity ──────────────

adminRouter.post('/api/probe/:cameraId', async (req: Request, res: Response) => {
  const { cameraId } = req.params;
  const sessions = getAllSessions();
  const camera = sessions.flatMap(s => s.cameras).find(c => c.id === cameraId);
  if (!camera) return res.status(404).json({ ok: false, error: 'Cámara no encontrada' });

  const CAMERA_PUBLIC_HOST = process.env.CAMERA_PUBLIC_HOST ?? '';
  const CAMERA_RTSP_PORT   = parseInt(process.env.CAMERA_RTSP_PORT ?? '554', 10);
  const host = CAMERA_PUBLIC_HOST || camera.ip;
  const port = CAMERA_PUBLIC_HOST ? CAMERA_RTSP_PORT : 554;
  const rtspUrl    = buildRtspUrl(camera, host, port);
  const streamName = `lollipop_${camera.id}`;

  // 1. Register stream in go2rtc
  try {
    const putRes = await fetch(
      `${GO2RTC_API}/api/streams?src=${encodeURIComponent(rtspUrl)}&name=${encodeURIComponent(streamName)}`,
      { method: 'PUT', signal: AbortSignal.timeout(5000) }
    );
    if (!putRes.ok && putRes.status !== 409) {
      return res.json({ ok: false, step: 'register', error: `go2rtc devolvió ${putRes.status}` });
    }
  } catch (err) {
    return res.json({ ok: false, step: 'go2rtc_unreachable', error: `go2rtc no disponible: ${err}` });
  }

  // 2. Wait and check if go2rtc established a producer (connected to RTSP)
  await new Promise(r => setTimeout(r, 3000));
  try {
    const infoRes = await fetch(`${GO2RTC_API}/api/streams`, { signal: AbortSignal.timeout(3000) });
    if (!infoRes.ok) return res.json({ ok: false, step: 'check', error: 'No se pudo leer streams de go2rtc' });
    const streams = await infoRes.json() as Record<string, { producers?: unknown[] }>;
    const info = streams[streamName];
    const producers = info?.producers ?? [];
    if (producers.length > 0) {
      return res.json({ ok: true, message: 'Conexión RTSP establecida ✓', producers: producers.length });
    }
    return res.json({
      ok: false,
      step: 'rtsp_connect',
      error: 'go2rtc registró el stream pero no pudo conectarse al RTSP. Verificá el port forwarding y que la cámara esté encendida.',
    });
  } catch (err) {
    return res.json({ ok: false, step: 'check', error: String(err) });
  }
});

async function checkGo2rtc(): Promise<[boolean, string[]]> {
  try {
    const res = await fetch(`${GO2RTC_API}/api/streams`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return [false, []];
    const data = await res.json() as Record<string, unknown>;
    return [true, Object.keys(data)];
  } catch {
    return [false, []];
  }
}

function hlsUrlForCamera(cameraId: string): string {
  const name = `lollipop_${cameraId}`;
  if (GO2RTC_PUBLIC_URL) return `${GO2RTC_PUBLIC_URL}/api/stream.m3u8?src=${name}`;
  if (BRIDGE_PUBLIC_URL) return `${BRIDGE_PUBLIC_URL}/hls/${name}/index.m3u8`;
  return `/hls/${name}/index.m3u8`;
}

// ── Dashboard HTML ───────────────────────────────────────────────────────────

adminRouter.get('/', (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(DASHBOARD_HTML);
});

const DASHBOARD_HTML = /* html */`<!DOCTYPE html>
<html lang="es" data-theme="light">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Lollibridge</title>
  <style>
    /* ── Tokens ── */
    [data-theme="light"] {
      --bg:#EEF2FF; --bg2:#FFFFFF; --bg3:#F8FAFF; --border:#E2E8F0;
      --text:#0F172A; --muted:#64748B; --muted2:#94A3B8;
      --accent:#2563EB; --accent-bg:#EFF6FF; --accent-h:#1D4ED8;
      --green:#10B981; --green-bg:#ECFDF5; --green-fg:#065F46;
      --red:#EF4444; --red-bg:#FEF2F2; --red-fg:#991B1B;
      --yellow:#F59E0B; --yellow-bg:#FFFBEB; --yellow-fg:#92400E;
      --shadow:0 1px 3px rgba(0,0,0,.06),0 4px 12px rgba(0,0,0,.04);
      --shadow-h:0 8px 24px rgba(37,99,235,.14);
      --cam-bg:#1C1F26;
    }
    [data-theme="dark"] {
      --bg:#0F172A; --bg2:#1E293B; --bg3:#334155; --border:#334155;
      --text:#F1F5F9; --muted:#94A3B8; --muted2:#64748B;
      --accent:#3B82F6; --accent-bg:rgba(59,130,246,.12); --accent-h:#2563EB;
      --green:#10B981; --green-bg:rgba(16,185,129,.12); --green-fg:#34D399;
      --red:#EF4444; --red-bg:rgba(239,68,68,.12); --red-fg:#FCA5A5;
      --yellow:#F59E0B; --yellow-bg:rgba(245,158,11,.12); --yellow-fg:#FCD34D;
      --shadow:0 2px 8px rgba(0,0,0,.4);
      --shadow-h:0 8px 24px rgba(0,0,0,.5);
      --cam-bg:#0F172A;
    }

    *,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
    body{font-family:system-ui,-apple-system,'Segoe UI',sans-serif;background:var(--bg);color:var(--text);min-height:100vh;transition:background .18s,color .18s}

    /* ── 3-col desktop layout ── */
    .shell{display:grid;grid-template-columns:170px 1fr 272px;min-height:100vh}

    /* ── Left sidebar (desktop) ── */
    .sidebar{background:var(--bg2);border-right:1px solid var(--border);display:flex;flex-direction:column;position:sticky;top:0;height:100vh;overflow-y:auto}
    .brand{padding:20px 16px 16px;border-bottom:1px solid var(--border);display:flex;align-items:center;gap:10px}
    .brand-icon{font-size:1.5rem}
    .b-name{font-weight:800;font-size:.88rem;letter-spacing:-.01em}
    .b-sub{font-size:.63rem;color:var(--muted);margin-top:1px}
    nav{flex:1;padding:12px 10px}
    .nav-item{display:flex;align-items:center;gap:9px;padding:9px 11px;border-radius:9px;font-size:.82rem;color:var(--muted);cursor:pointer;border:none;background:none;width:100%;text-align:left;transition:all .15s;margin-bottom:2px;font-weight:500}
    .nav-item:hover{background:var(--bg3);color:var(--text)}
    .nav-item.active{background:var(--accent);color:#fff;font-weight:600}
    .ni{width:18px;text-align:center;flex-shrink:0}
    .sidebar-foot{padding:10px 10px 14px;border-top:1px solid var(--border)}
    .live-row{display:flex;align-items:center;gap:5px;font-size:.68rem;color:var(--muted);padding:4px 11px 7px}
    .dot{display:inline-block;width:6px;height:6px;border-radius:50%;background:var(--green);animation:pulse 2s infinite}
    @keyframes pulse{0%,100%{opacity:1}50%{opacity:.3}}
    .theme-btn{display:flex;align-items:center;gap:7px;padding:9px 11px;border-radius:9px;font-size:.82rem;color:var(--muted);cursor:pointer;border:none;background:none;width:100%;text-align:left;transition:all .15s;font-weight:500}
    .theme-btn:hover{background:var(--bg3);color:var(--text)}

    /* ── Mobile topbar ── */
    .mob-bar{display:none;height:52px;background:var(--bg2);border-bottom:1px solid var(--border);align-items:center;padding:0 14px;gap:10px;position:sticky;top:0;z-index:40}
    .hamburger{background:none;border:none;cursor:pointer;font-size:1.2rem;color:var(--muted);padding:5px 7px;border-radius:7px}
    .hamburger:hover{background:var(--bg3)}
    .mob-title{font-weight:700;font-size:.92rem;flex:1}
    .overlay{display:none;position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:38}
    .overlay.on{display:block}

    /* ── Center ── */
    .center{min-width:0;display:flex;flex-direction:column}
    .c-head{padding:22px 22px 0;display:flex;align-items:center;justify-content:space-between;gap:10px}
    .page-title{font-size:1.2rem;font-weight:800;letter-spacing:-.02em}
    .c-actions{display:flex;align-items:center;gap:8px}
    .status-bar{display:flex;align-items:center;gap:14px;padding:10px 22px 0;flex-wrap:wrap}
    .sb{display:flex;align-items:center;gap:5px;font-size:.73rem;color:var(--muted)}
    .sd{width:6px;height:6px;border-radius:50%;flex-shrink:0}
    .sd.ok{background:var(--green);animation:pulse 2s infinite}
    .sd.err{background:var(--red)}
    .sd.off{background:var(--muted2)}
    .sb strong{color:var(--text);font-weight:600}
    .content{padding:16px 22px 24px;flex:1}
    .tab-panel{display:none}.tab-panel.active{display:block}

    /* Section */
    .sec{margin-bottom:22px}
    .sec-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:12px}
    .sec-title{font-size:.92rem;font-weight:700}
    .sec-tabs{display:flex;gap:2px;background:var(--bg3);border-radius:8px;padding:3px}
    .sec-tab{padding:5px 11px;border-radius:6px;font-size:.74rem;font-weight:500;color:var(--muted);cursor:pointer;border:none;background:none;transition:all .15s}
    .sec-tab.on{background:var(--bg2);color:var(--text);box-shadow:0 1px 3px rgba(0,0,0,.08)}

    /* Camera grid */
    .cam-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:12px}
    .cam-card{background:var(--bg2);border-radius:14px;overflow:hidden;box-shadow:var(--shadow);cursor:pointer;transition:box-shadow .15s,transform .15s;border:2px solid transparent}
    .cam-card:hover{box-shadow:var(--shadow-h);transform:translateY(-2px)}
    .cam-card.sel{border-color:var(--accent)}
    .cam-thumb{position:relative;background:var(--cam-bg);aspect-ratio:16/9;display:flex;align-items:center;justify-content:center}
    .cam-badge{position:absolute;top:8px;left:8px;display:flex;align-items:center;gap:4px;background:rgba(0,0,0,.55);backdrop-filter:blur(4px);border-radius:999px;padding:3px 7px;font-size:.67rem;color:#fff;font-weight:600}
    .rec{width:5px;height:5px;border-radius:50%;background:#EF4444;animation:pulse 1.2s infinite}
    .dot-off{width:5px;height:5px;border-radius:50%;background:#94A3B8}
    .cam-enlarge{position:absolute;bottom:7px;right:7px;background:rgba(0,0,0,.45);backdrop-filter:blur(4px);border:none;border-radius:7px;padding:4px 8px;color:#fff;font-size:.67rem;cursor:pointer;transition:background .12s}
    .cam-enlarge:hover{background:rgba(0,0,0,.65)}
    .cam-info{padding:11px 13px;display:flex;align-items:center;justify-content:space-between;gap:6px}
    .cam-name{font-weight:600;font-size:.82rem}
    .cam-ip{font-size:.67rem;color:var(--muted);font-family:monospace;margin-top:2px}
    .cpill{font-size:.68rem;padding:2px 7px;border-radius:999px;font-weight:600;white-space:nowrap;flex-shrink:0}
    .p-ok{background:var(--green-bg);color:var(--green-fg)}
    .p-err{background:var(--red-bg);color:var(--red-fg)}
    .p-warn{background:var(--yellow-bg);color:var(--yellow-fg)}

    /* Featured stream */
    .featured{background:var(--bg2);border-radius:14px;overflow:hidden;box-shadow:var(--shadow)}
    .feat-video{background:var(--cam-bg);aspect-ratio:16/9;position:relative;display:flex;align-items:center;justify-content:center}
    .feat-badge{position:absolute;top:12px;left:12px;display:flex;align-items:center;gap:5px;background:rgba(0,0,0,.5);backdrop-filter:blur(6px);border-radius:999px;padding:4px 10px;font-size:.7rem;color:#fff;font-weight:600}
    .feat-body{padding:14px 16px}
    .feat-title{font-size:.88rem;font-weight:700;margin-bottom:11px}
    .ctrl-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
    .ctrl-btn{display:flex;flex-direction:column;align-items:center;gap:5px;padding:11px 6px;border-radius:10px;background:var(--bg3);border:none;cursor:pointer;font-size:.68rem;color:var(--muted);font-weight:500;transition:all .12s}
    .ctrl-btn:hover{background:var(--border);color:var(--text)}
    .ctrl-btn.on{background:var(--accent-bg);color:var(--accent)}
    .ctrl-icon{font-size:1.15rem;line-height:1}
    .probe-out{padding:8px 10px;border-radius:7px;font-size:.76rem;display:none;margin-top:8px}
    .probe-out.ok{background:var(--green-bg);color:var(--green-fg);display:block}
    .probe-out.err{background:var(--red-bg);color:var(--red-fg);display:block}

    /* ── Right panel ── */
    .right-panel{background:var(--bg2);border-left:1px solid var(--border);display:flex;flex-direction:column;overflow-y:auto;position:sticky;top:0;height:100vh}
    .rp-head{padding:18px 14px 12px;border-bottom:1px solid var(--border);display:flex;align-items:center;gap:10px}
    .rp-av{width:32px;height:32px;border-radius:50%;background:var(--accent-bg);display:flex;align-items:center;justify-content:center;font-size:.95rem;flex-shrink:0}
    .rp-name{font-weight:700;font-size:.84rem}
    .rp-role{font-size:.67rem;color:var(--muted)}
    .rp-body{flex:1;padding:12px 12px;display:flex;flex-direction:column;gap:11px;overflow-y:auto}
    .rc{background:var(--bg3);border-radius:11px;padding:11px 12px;border:1px solid var(--border)}
    .rc-title{font-size:.74rem;font-weight:700;margin-bottom:9px;display:flex;align-items:center;justify-content:space-between}
    .rc-action{color:var(--muted);font-weight:400;font-size:.68rem;cursor:pointer;border:none;background:none;padding:0}
    .rc-action:hover{color:var(--accent)}
    .sr{display:flex;align-items:center;justify-content:space-between;padding:5px 0;border-bottom:1px solid var(--border);font-size:.78rem}
    .sr:last-child{border:none;padding-bottom:0}
    .sn{font-weight:500}
    .sv{display:flex;align-items:center;gap:4px;font-size:.71rem;font-weight:600}
    .sv.ok{color:var(--green)}.sv.err{color:var(--red)}.sv.off{color:var(--muted)}
    .tr{display:flex;align-items:center;justify-content:space-between;padding:5px 0;border-bottom:1px solid var(--border);font-size:.78rem;font-weight:500}
    .tr:last-child{border:none}
    .sw{position:relative;width:32px;height:17px;flex-shrink:0}
    .sw input{opacity:0;width:0;height:0}
    .sl{position:absolute;inset:0;background:var(--border);border-radius:999px;cursor:pointer;transition:background .18s}
    .sl::before{content:'';position:absolute;width:11px;height:11px;border-radius:50%;background:#fff;top:3px;left:3px;transition:transform .18s;box-shadow:0 1px 2px rgba(0,0,0,.2)}
    input:checked+.sl{background:var(--accent)}
    input:checked+.sl::before{transform:translateX(15px)}
    .uc{margin-bottom:7px}
    .ul{font-size:.64rem;color:var(--muted);margin-bottom:3px;font-weight:600;text-transform:uppercase;letter-spacing:.05em}
    .ur{display:flex;gap:4px}
    .ui{flex:1;min-width:0;background:var(--bg2);border:1px solid var(--border);border-radius:6px;padding:5px 7px;color:var(--text);font-family:monospace;font-size:.66rem;outline:none;transition:border .15s}
    .ui:focus{border-color:var(--accent)}
    .ub{padding:5px 7px;background:var(--bg2);border:1px solid var(--border);border-radius:6px;cursor:pointer;font-size:.66rem;color:var(--muted);white-space:nowrap;transition:all .15s}
    .ub:hover{border-color:var(--accent);color:var(--accent)}
    .ub.cp{border-color:var(--green);color:var(--green)}

    /* Buttons */
    .btn{display:inline-flex;align-items:center;gap:5px;padding:7px 13px;border-radius:9px;font-size:.8rem;font-weight:500;cursor:pointer;border:none;white-space:nowrap;transition:all .15s}
    .btn-ghost{background:var(--bg3);color:var(--text)}.btn-ghost:hover{background:var(--border)}
    .btn-primary{background:var(--accent);color:#fff}.btn-primary:hover{background:var(--accent-h)}
    .btn-sm{padding:5px 10px;font-size:.74rem}

    /* Steps */
    .steps{border-radius:12px;overflow:hidden;border:1px solid var(--border)}
    .step{background:var(--bg2);padding:16px 18px;display:flex;gap:12px}
    .step+.step{border-top:1px solid var(--border)}
    .step-n{width:24px;height:24px;border-radius:50%;background:var(--accent);color:#fff;display:flex;align-items:center;justify-content:center;font-size:.7rem;font-weight:800;flex-shrink:0;margin-top:1px}
    .step-n.done{background:var(--green)}
    .step-t{font-weight:600;margin-bottom:4px;font-size:.84rem}
    .step-d{font-size:.79rem;color:var(--muted);line-height:1.6}
    .step-d code{background:var(--bg3);padding:1px 4px;border-radius:4px;font-size:.75rem}
    .cr{display:flex;gap:6px;margin-top:8px}
    .ci{flex:1;min-width:0;background:var(--bg3);border:1px solid var(--border);border-radius:7px;padding:7px 10px;color:var(--text);font-family:monospace;font-size:.74rem;outline:none;transition:border .15s}
    .ci:focus{border-color:var(--accent)}
    .cb{padding:7px 10px;border-radius:7px;background:var(--bg3);border:1px solid var(--border);color:var(--muted);cursor:pointer;font-size:.74rem;white-space:nowrap;transition:all .15s;min-width:60px}
    .cb:hover{border-color:var(--accent);color:var(--text)}
    .cb.cp{border-color:var(--green);color:var(--green)}
    .dlabel{font-size:.65rem;color:var(--muted);text-transform:uppercase;letter-spacing:.06em;font-weight:600;margin-bottom:3px}

    /* Stream card */
    .stream-card{background:var(--bg2);border-radius:12px;padding:13px 15px;box-shadow:var(--shadow)}

    /* Mobile bottom nav */
    .bottom-nav{display:none;position:fixed;bottom:0;left:0;right:0;background:var(--bg2);border-top:1px solid var(--border);padding:6px 8px calc(8px + env(safe-area-inset-bottom));z-index:50;grid-template-columns:repeat(4,1fr)}
    .bnav-btn{display:flex;flex-direction:column;align-items:center;gap:3px;padding:5px 4px;border-radius:8px;font-size:.59rem;color:var(--muted);cursor:pointer;border:none;background:none;transition:all .15s;font-weight:500}
    .bnav-btn:hover{background:var(--bg3);color:var(--text)}
    .bnav-btn.active{color:var(--accent);font-weight:700}
    .bnav-icon{font-size:1.15rem;line-height:1}

    /* Details drawer */
    .details-card{background:var(--bg2);border-radius:14px;padding:16px;box-shadow:var(--shadow);margin-top:14px}

    /* Responsive */
    @media(max-width:1100px){.shell{grid-template-columns:170px 1fr}.right-panel{display:none}}
    @media(max-width:720px){
      .shell{grid-template-columns:1fr}
      .mob-bar{display:flex}
      .sidebar{position:fixed;top:0;left:0;bottom:0;width:200px;z-index:39;transform:translateX(-100%);transition:transform .18s}
      .sidebar.open{transform:translateX(0)}
      .bottom-nav{display:grid}
      .c-head{padding:14px 16px 0}
      .status-bar{padding:8px 16px 0}
      .content{padding:12px 16px 90px}
      .cam-grid{grid-template-columns:1fr 1fr;gap:10px}
    }
    @media(max-width:420px){.cam-grid{grid-template-columns:1fr}}
  </style>
</head>
<body>

<div class="overlay" id="overlay" onclick="closeSidebar()"></div>

<!-- Mobile topbar -->
<header class="mob-bar">
  <button class="hamburger" onclick="toggleSidebar()">☰</button>
  <span class="mob-title" id="mob-title">Dashboard</span>
  <button onclick="toggleTheme()" style="background:none;border:none;cursor:pointer;font-size:1.05rem;padding:5px 8px;border-radius:7px;color:var(--muted)" id="mob-theme-btn">🌙</button>
</header>

<div class="shell">

  <!-- ── Left sidebar ── -->
  <aside class="sidebar" id="sidebar">
    <div class="brand">
      <span class="brand-icon">🍭</span>
      <div>
        <div class="b-name">Lollibridge</div>
        <div class="b-sub">Google Home Connector</div>
      </div>
    </div>
    <nav>
      <button class="nav-item active" id="nav-dashboard" onclick="showTab('dashboard')"><span class="ni">📊</span>Dashboard</button>
      <button class="nav-item" id="nav-cameras" onclick="showTab('cameras')"><span class="ni">📷</span>Cámaras</button>
      <button class="nav-item" id="nav-setup" onclick="showTab('setup')"><span class="ni">🏠</span>Google Home</button>
      <button class="nav-item" id="nav-streams" onclick="showTab('streams')"><span class="ni">📡</span>Streams</button>
    </nav>
    <div class="sidebar-foot">
      <div class="live-row"><span class="dot"></span>Auto-refresh 10s</div>
      <button class="theme-btn" onclick="toggleTheme()"><span id="theme-icon">🌙</span><span id="theme-label">Modo oscuro</span></button>
    </div>
  </aside>

  <!-- ── Center ── -->
  <div class="center">
    <div class="c-head">
      <div class="page-title" id="page-title">Dashboard Control</div>
      <div class="c-actions">
        <button class="btn btn-primary btn-sm" id="discover-btn" onclick="discoverCameras()">🔍 Redescubrir</button>
      </div>
    </div>

    <div class="status-bar">
      <div class="sb"><span class="sd ok"></span><strong>Bridge</strong>&nbsp;Online</div>
      <div class="sb"><span class="sd ok" id="sb-g2-dot"></span><strong>go2rtc</strong>&nbsp;<span id="sb-g2">verificando</span></div>
      <div class="sb"><span class="sd ok" id="sb-cam-dot"></span><span id="sb-cams">— cámaras</span></div>
      <div class="sb" style="margin-left:auto;font-size:.68rem" id="sb-time">Cargando…</div>
    </div>

    <div class="content">

      <!-- ── Dashboard ── -->
      <div id="tab-dashboard" class="tab-panel active">
        <div class="sec">
          <div class="sec-head">
            <div class="sec-title">Lista de Cámaras</div>
            <div class="sec-tabs">
              <button class="sec-tab on" onclick="filterCams('all',this)">Todas</button>
              <button class="sec-tab" onclick="filterCams('online',this)">Online</button>
              <button class="sec-tab" onclick="filterCams('offline',this)">Offline</button>
            </div>
          </div>
          <div class="cam-grid" id="cam-grid"></div>
        </div>

        <div class="sec">
          <div class="sec-head"><div class="sec-title">Stream en Vivo</div></div>
          <div class="featured">
            <div class="feat-video" id="feat-video">
              <div style="color:#475569;font-size:.8rem;text-align:center">
                <div style="font-size:2rem;margin-bottom:6px">📷</div>
                Seleccioná una cámara arriba
              </div>
            </div>
            <div class="feat-body">
              <div class="feat-title" id="feat-title">Seleccioná una cámara para ver el stream</div>
              <div class="ctrl-grid">
                <button class="ctrl-btn" onclick="this.classList.toggle('on')"><span class="ctrl-icon">🔊</span>Sonido</button>
                <button class="ctrl-btn" id="probe-feat-btn" onclick="probeFeat()"><span class="ctrl-icon">🔌</span>Probar RTSP</button>
                <button class="ctrl-btn" onclick="copyFeatHls()"><span class="ctrl-icon">📋</span>Copiar URL</button>
                <button class="ctrl-btn" onclick="this.classList.toggle('on')"><span class="ctrl-icon">👁</span>Detección</button>
                <button class="ctrl-btn" onclick="this.classList.toggle('on')"><span class="ctrl-icon">📷</span>360°</button>
                <button class="ctrl-btn" onclick="this.classList.toggle('on')"><span class="ctrl-icon">🌙</span>Infrarrojo</button>
              </div>
              <div id="feat-probe-out"></div>
            </div>
          </div>
        </div>
      </div>

      <!-- ── Cámaras ── -->
      <div id="tab-cameras" class="tab-panel">
        <div class="sec">
          <div class="sec-head"><div class="sec-title">Todas las cámaras</div></div>
          <div class="cam-grid" id="cam-grid-2"></div>
        </div>
        <div id="cam-details-wrap"></div>
      </div>

      <!-- ── Setup ── -->
      <div id="tab-setup" class="tab-panel">
        <div class="sec">
          <div class="sec-head"><div class="sec-title">Configuración Google Home</div></div>
          <div class="steps">
            <div class="step">
              <div class="step-n">1</div>
              <div>
                <div class="step-t">Crear proyecto en Google Home Developer Console</div>
                <div class="step-d">Andá a <a href="https://console.home.google.com" target="_blank" style="color:var(--accent)">console.home.google.com</a> → <strong>Add project</strong> → <strong>Smart Home</strong>.<br>En <em>Develop → Actions</em>, configurá el <strong>Fulfillment URL</strong>:</div>
                <div class="cr"><input class="ci" id="s-webhook" readonly placeholder="Configure BRIDGE_PUBLIC_URL en .env"><button class="cb" onclick="copyInput('s-webhook',this)">Copiar</button></div>
              </div>
            </div>
            <div class="step">
              <div class="step-n">2</div>
              <div style="flex:1">
                <div class="step-t">Account Linking — OAuth 2.0</div>
                <div class="step-d">En <em>Develop → Account linking</em> → <strong>OAuth</strong> → <strong>Authorization Code</strong>. Usá el <code>GOOGLE_CLIENT_ID</code> y <code>GOOGLE_CLIENT_SECRET</code> de tu <code>.env</code>:</div>
                <div style="display:flex;flex-direction:column;gap:7px;margin-top:8px">
                  <div>
                    <div class="dlabel">Authorization URL</div>
                    <div class="cr"><input class="ci" id="s-auth" readonly placeholder="—"><button class="cb" onclick="copyInput('s-auth',this)">Copiar</button></div>
                  </div>
                  <div>
                    <div class="dlabel">Token URL</div>
                    <div class="cr"><input class="ci" id="s-token" readonly placeholder="—"><button class="cb" onclick="copyInput('s-token',this)">Copiar</button></div>
                  </div>
                </div>
              </div>
            </div>
            <div class="step">
              <div class="step-n">3</div>
              <div>
                <div class="step-t">Port forwarding del router</div>
                <div class="step-d">Creá una regla en tu router:<br><code>TCP externo 554 → IP de la cámara : 554</code><br>Luego en <code>.env</code>: <code>CAMERA_PUBLIC_HOST=tu-ip-publica-o-ddns</code></div>
              </div>
            </div>
            <div class="step">
              <div class="step-n">4</div>
              <div>
                <div class="step-t">Vincular en Google Home app</div>
                <div class="step-d">Google Home → <strong>+</strong> → Configurar dispositivo → Compatible con Google → buscá tu proyecto → iniciá sesión con tus credenciales Lollipop.</div>
              </div>
            </div>
            <div class="step">
              <div class="step-n done">✓</div>
              <div>
                <div class="step-t">¡Listo!</div>
                <div class="step-d"><em>"Ok Google, mostrame la cámara Lollipop"</em></div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- ── Streams ── -->
      <div id="tab-streams" class="tab-panel">
        <div class="sec">
          <div class="sec-head"><div class="sec-title">URLs HLS</div></div>
          <div id="stream-list" style="display:flex;flex-direction:column;gap:10px"></div>
        </div>
      </div>

    </div><!-- /content -->
  </div><!-- /center -->

  <!-- ── Right panel ── -->
  <aside class="right-panel">
    <div class="rp-head">
      <div class="rp-av">🍭</div>
      <div>
        <div class="rp-name">Lollibridge</div>
        <div class="rp-role">Panel de control</div>
      </div>
    </div>
    <div class="rp-body">

      <div class="rc">
        <div class="rc-title">Sistema <button class="rc-action" onclick="fetchStatus()">↻ Actualizar</button></div>
        <div class="sr"><span class="sn">Bridge</span><span class="sv ok">● Online</span></div>
        <div class="sr"><span class="sn">go2rtc</span><span class="sv ok" id="rp-g2">● Verificando</span></div>
        <div class="sr"><span class="sn">Streams</span><span class="sv off" id="rp-streams">—</span></div>
        <div class="sr"><span class="sn">Cámaras online</span><span class="sv off" id="rp-cams-cnt">—</span></div>
      </div>

      <div class="rc">
        <div class="rc-title">Dispositivos</div>
        <div id="rp-cam-list"></div>
      </div>

      <div class="rc">
        <div class="rc-title">Controles rápidos</div>
        <div class="tr">Motion Detection<label class="sw"><input type="checkbox" checked><span class="sl"></span></label></div>
        <div class="tr">Kids Monitor<label class="sw"><input type="checkbox" checked><span class="sl"></span></label></div>
        <div class="tr">Night Mode<label class="sw"><input type="checkbox"><span class="sl"></span></label></div>
        <div class="tr">Notificaciones<label class="sw"><input type="checkbox" checked><span class="sl"></span></label></div>
      </div>

      <div class="rc">
        <div class="rc-title">Google Home URLs</div>
        <div class="uc"><div class="ul">Webhook</div><div class="ur"><input class="ui" id="rp-webhook" readonly placeholder="—"><button class="ub" onclick="copyInput('rp-webhook',this)">Copiar</button></div></div>
        <div class="uc"><div class="ul">Auth URL</div><div class="ur"><input class="ui" id="rp-auth" readonly placeholder="—"><button class="ub" onclick="copyInput('rp-auth',this)">Copiar</button></div></div>
        <div class="uc"><div class="ul">Token URL</div><div class="ur"><input class="ui" id="rp-token" readonly placeholder="—"><button class="ub" onclick="copyInput('rp-token',this)">Copiar</button></div></div>
      </div>

    </div>
  </aside>

</div><!-- /shell -->

<!-- Mobile bottom nav -->
<nav class="bottom-nav">
  <button class="bnav-btn active" id="bnav-dashboard" onclick="showTab('dashboard')"><span class="bnav-icon">📊</span>Dashboard</button>
  <button class="bnav-btn" id="bnav-cameras" onclick="showTab('cameras')"><span class="bnav-icon">📷</span>Cámaras</button>
  <button class="bnav-btn" id="bnav-setup" onclick="showTab('setup')"><span class="bnav-icon">🏠</span>Setup</button>
  <button class="bnav-btn" id="bnav-streams" onclick="showTab('streams')"><span class="bnav-icon">📡</span>Streams</button>
</nav>

<script>
// ── HLS.js ────────────────────────────────────────────────────────────────────
const _s = document.createElement('script');
_s.src = 'https://cdn.jsdelivr.net/npm/hls.js@latest/dist/hls.min.js';
document.head.appendChild(_s);

// ── Theme ─────────────────────────────────────────────────────────────────────
const root = document.documentElement;
let theme = localStorage.getItem('theme') ||
  (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');

function applyTheme(t) {
  theme = t;
  root.setAttribute('data-theme', t);
  localStorage.setItem('theme', t);
  const dark = t === 'dark';
  document.getElementById('theme-icon').textContent = dark ? '☀️' : '🌙';
  document.getElementById('theme-label').textContent = dark ? 'Modo claro' : 'Modo oscuro';
  document.getElementById('mob-theme-btn').textContent = dark ? '☀️' : '🌙';
}
function toggleTheme() { applyTheme(theme === 'dark' ? 'light' : 'dark'); }
applyTheme(theme);

// ── Sidebar ───────────────────────────────────────────────────────────────────
function toggleSidebar() {
  document.getElementById('sidebar').classList.toggle('open');
  document.getElementById('overlay').classList.toggle('on');
}
function closeSidebar() {
  document.getElementById('sidebar').classList.remove('open');
  document.getElementById('overlay').classList.remove('on');
}

// ── Tabs ──────────────────────────────────────────────────────────────────────
const TABS = { dashboard:'Dashboard Control', cameras:'Cámaras', setup:'Google Home Setup', streams:'Streams HLS' };
let activeTab = 'dashboard';

function showTab(tab) {
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
  document.getElementById('tab-' + tab).classList.add('active');
  document.querySelectorAll('.nav-item').forEach(b => b.classList.remove('active'));
  document.getElementById('nav-' + tab)?.classList.add('active');
  document.querySelectorAll('.bnav-btn').forEach(b => b.classList.remove('active'));
  document.getElementById('bnav-' + tab)?.classList.add('active');
  document.getElementById('page-title').textContent = TABS[tab] || tab;
  document.getElementById('mob-title').textContent = TABS[tab] || tab;
  activeTab = tab;
  if (window.innerWidth <= 720) closeSidebar();
  if (lastStatus) render(lastStatus);
}

// ── Filter ────────────────────────────────────────────────────────────────────
let camFilter = 'all';
function filterCams(f, btn) {
  camFilter = f;
  document.querySelectorAll('.sec-tab').forEach(t => t.classList.remove('on'));
  btn.classList.add('on');
  if (lastStatus) renderCamGrid('cam-grid', lastStatus.cameras);
}

// ── Status ────────────────────────────────────────────────────────────────────
let lastStatus = null;
let selectedCam = null;
let featHls = null;

async function fetchStatus() {
  try {
    const r = await fetch('/api/status');
    lastStatus = await r.json();
    render(lastStatus);
    document.getElementById('sb-time').textContent = 'Act. ' + new Date().toLocaleTimeString('es');
  } catch {
    document.getElementById('sb-time').textContent = 'Error de conexión';
  }
}

function render(d) {
  const g2ok = d.go2rtc.ok;
  document.getElementById('sb-g2-dot').className = 'sd ' + (g2ok ? 'ok' : 'err');
  document.getElementById('sb-g2').textContent = g2ok ? 'conectado' : 'sin conexión';
  const online = d.cameras.filter(c => c.online).length;
  document.getElementById('sb-cams').textContent = \`\${online}/\${d.cameras.length} cámaras online\`;

  document.getElementById('rp-g2').className = 'sv ' + (g2ok ? 'ok' : 'err');
  document.getElementById('rp-g2').textContent = g2ok ? '● Conectado' : '● Sin conexión';
  document.getElementById('rp-streams').textContent = d.go2rtc.streams.length + ' stream(s)';
  document.getElementById('rp-cams-cnt').textContent = \`\${online} / \${d.cameras.length}\`;

  fill('s-webhook', d.googleHome.webhookUrl);
  fill('s-auth',    d.googleHome.authorizeUrl);
  fill('s-token',   d.googleHome.tokenUrl);
  fill('rp-webhook', d.googleHome.webhookUrl);
  fill('rp-auth',    d.googleHome.authorizeUrl);
  fill('rp-token',   d.googleHome.tokenUrl);

  renderCamGrid('cam-grid',   d.cameras);
  renderCamGrid('cam-grid-2', d.cameras);
  renderRpCams(d.cameras);
  renderStreamList(d.cameras);
}

function fill(id, v) { const el = document.getElementById(id); if (el) el.value = v || ''; }

// ── Camera grid ───────────────────────────────────────────────────────────────
function esc(s) {
  return String(s).replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

function filteredCams(cameras) {
  if (camFilter === 'online')  return cameras.filter(c => c.online);
  if (camFilter === 'offline') return cameras.filter(c => !c.online);
  return cameras;
}

function camCardHtml(c) {
  const sel = selectedCam?.id === c.id ? ' sel' : '';
  const badge = c.online
    ? \`<div class="cam-badge"><span class="rec"></span>LIVE</div>\`
    : \`<div class="cam-badge"><span class="dot-off"></span>OFFLINE</div>\`;
  return \`<div class="cam-card\${sel}" onclick="selectCam('\${esc(c.id)}')">
  <div class="cam-thumb">
    \${badge}
    <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="\${c.online ? '#3B82F6' : '#475569'}" stroke-width="1.5"><path d="M15 10l4.553-2.069A1 1 0 0121 8.869v6.262a1 1 0 01-1.447.894L15 14M3 8a2 2 0 012-2h10a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V8z"/></svg>
    <button class="cam-enlarge" onclick="event.stopPropagation();selectCam('\${esc(c.id)}')">▶ Ver</button>
  </div>
  <div class="cam-info">
    <div>
      <div class="cam-name">\${esc(c.name)}</div>
      <div class="cam-ip">\${esc(c.ip)}</div>
    </div>
    <span class="cpill \${c.online ? 'p-ok' : 'p-err'}">\${c.online ? 'Online' : 'Offline'}</span>
  </div>
</div>\`;
}

function renderCamGrid(id, cameras) {
  const el = document.getElementById(id);
  if (!el) return;
  const list = id === 'cam-grid' ? filteredCams(cameras) : cameras;
  el.innerHTML = list.length
    ? list.map(camCardHtml).join('')
    : '<div style="padding:28px;text-align:center;color:var(--muted);font-size:.82rem;background:var(--bg2);border-radius:12px;border:1px dashed var(--border)">📷<br><br>No hay cámaras vinculadas.<br>Vinculá tu cuenta desde Google Home.</div>';
}

// ── Select camera ─────────────────────────────────────────────────────────────
function selectCam(id) {
  if (!lastStatus) return;
  selectedCam = lastStatus.cameras.find(c => c.id === id);
  renderCamGrid('cam-grid',   lastStatus.cameras);
  renderCamGrid('cam-grid-2', lastStatus.cameras);
  if (!selectedCam) return;

  document.getElementById('feat-title').textContent =
    selectedCam.name + (selectedCam.online ? ' — En vivo' : ' — Offline');
  document.getElementById('feat-probe-out').innerHTML = '';

  const fv = document.getElementById('feat-video');
  if (featHls) { featHls.destroy(); featHls = null; }

  if (selectedCam.online && selectedCam.hlsUrl) {
    const video = document.createElement('video');
    video.style.cssText = 'width:100%;height:100%;object-fit:cover;display:block';
    video.controls = true; video.autoplay = true; video.muted = true; video.playsInline = true;
    fv.innerHTML = '';
    fv.appendChild(video);
    const badge = document.createElement('div');
    badge.className = 'feat-badge';
    badge.innerHTML = '<span class="rec"></span>' + esc(selectedCam.name);
    fv.appendChild(badge);
    if (typeof Hls !== 'undefined' && Hls.isSupported()) {
      featHls = new Hls();
      featHls.loadSource(selectedCam.hlsUrl);
      featHls.attachMedia(video);
      featHls.on(Hls.Events.MANIFEST_PARSED, () => video.play().catch(() => {}));
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = selectedCam.hlsUrl; video.play().catch(() => {});
    }
  } else {
    fv.innerHTML = \`<div style="color:#475569;font-size:.8rem;text-align:center"><div style="font-size:2rem;margin-bottom:6px">📷</div>\${selectedCam.online ? 'Stream no disponible' : 'Cámara offline'}</div>\`;
  }

  if (activeTab === 'cameras') showCamDetails(selectedCam);
}

// ── Camera details (tab Cámaras) ──────────────────────────────────────────────
function showCamDetails(c) {
  const wrap = document.getElementById('cam-details-wrap');
  if (!wrap) return;
  wrap.innerHTML = \`<div class="details-card">
  <div style="font-weight:700;margin-bottom:11px;font-size:.86rem">🔧 \${esc(c.name)}</div>
  <div class="dlabel">IP local</div>
  <div class="cr" style="margin-bottom:8px"><input class="ci" id="d-ip" value="\${esc(c.ip)}" readonly><button class="cb" onclick="copyInput('d-ip',this)">Copiar</button></div>
  <div class="dlabel">RTSP URL</div>
  <div class="cr" style="margin-bottom:8px"><input class="ci" id="d-rtsp" value="\${esc(c.rtspUrl || '—')}" readonly><button class="cb" onclick="copyInput('d-rtsp',this)">Copiar</button></div>
  <div class="dlabel">HLS URL</div>
  <div class="cr" style="margin-bottom:10px"><input class="ci" id="d-hls" value="\${esc(c.hlsUrl)}" readonly><button class="cb" onclick="copyInput('d-hls',this)">Copiar</button></div>
  <div id="d-probe-\${esc(c.id)}"></div>
  <button class="btn btn-primary btn-sm" onclick="probeCamera('\${esc(c.id)}','d-probe-\${esc(c.id)}',this)">🔌 Probar RTSP</button>
</div>\`;
}

// ── Right panel camera list ───────────────────────────────────────────────────
function renderRpCams(cameras) {
  const el = document.getElementById('rp-cam-list');
  if (!el) return;
  el.innerHTML = cameras.length
    ? cameras.map(c => \`<div class="sr"><span class="sn">\${esc(c.name)}</span><span class="sv \${c.online ? 'ok' : 'off'}">\${c.online ? '● Online' : '● Offline'}</span></div>\`).join('')
    : '<div style="color:var(--muted);font-size:.75rem;padding:4px 0">No hay cámaras vinculadas.</div>';
}

// ── Stream list ───────────────────────────────────────────────────────────────
function renderStreamList(cameras) {
  const el = document.getElementById('stream-list');
  if (!el) return;
  el.innerHTML = cameras.length
    ? cameras.map(c => \`<div class="stream-card">
  <div style="font-weight:600;margin-bottom:8px;font-size:.84rem;display:flex;align-items:center;gap:7px">\${esc(c.name)}<span class="cpill \${c.online ? 'p-ok' : 'p-err'}">\${c.online ? 'Online' : 'Offline'}</span></div>
  <div class="dlabel">HLS URL</div>
  <div class="cr"><input class="ci" id="hls-\${esc(c.id)}" value="\${esc(c.hlsUrl)}" readonly><button class="cb" onclick="copyInput('hls-\${esc(c.id)}',this)">Copiar</button></div>
</div>\`).join('')
    : '<div style="color:var(--muted);font-size:.82rem;padding:20px;text-align:center">No hay streams todavía.</div>';
}

// ── Probe featured ────────────────────────────────────────────────────────────
async function probeFeat() {
  if (!selectedCam) { alert('Seleccioná una cámara primero'); return; }
  const btn = document.getElementById('probe-feat-btn');
  const out = document.getElementById('feat-probe-out');
  btn.disabled = true; btn.querySelector('.ctrl-icon').textContent = '⏳';
  out.innerHTML = '';
  try {
    const r = await fetch('/api/probe/' + selectedCam.id, { method: 'POST' });
    const data = await r.json();
    out.innerHTML = \`<div class="probe-out \${data.ok ? 'ok' : 'err'}" style="display:block">\${data.ok ? '✓ ' + data.message : '✗ ' + data.error}</div>\`;
  } catch (e) {
    out.innerHTML = \`<div class="probe-out err" style="display:block">✗ Error: \${e}</div>\`;
  } finally {
    btn.disabled = false; btn.querySelector('.ctrl-icon').textContent = '🔌';
  }
}

// ── Copy featured HLS ─────────────────────────────────────────────────────────
function copyFeatHls() {
  if (!selectedCam?.hlsUrl) { alert('Seleccioná una cámara primero'); return; }
  navigator.clipboard.writeText(selectedCam.hlsUrl).catch(() => {});
}

// ── Probe camera (details panel) ──────────────────────────────────────────────
async function probeCamera(cameraId, probeId, btn) {
  const resultEl = document.getElementById(probeId);
  btn.disabled = true; btn.textContent = '⏳ Probando…';
  if (resultEl) { resultEl.className = 'probe-out'; resultEl.style.display = 'none'; resultEl.textContent = ''; }
  try {
    const r = await fetch('/api/probe/' + cameraId, { method: 'POST' });
    const data = await r.json();
    if (resultEl) {
      resultEl.className = 'probe-out ' + (data.ok ? 'ok' : 'err');
      resultEl.style.display = 'block';
      resultEl.textContent = data.ok ? '✓ ' + data.message : '✗ ' + data.error;
    }
  } catch (e) {
    if (resultEl) { resultEl.className = 'probe-out err'; resultEl.style.display = 'block'; resultEl.textContent = '✗ ' + e; }
  } finally {
    btn.disabled = false; btn.textContent = '🔌 Probar RTSP';
  }
}

// ── Discover cameras ──────────────────────────────────────────────────────────
async function discoverCameras() {
  const btn = document.getElementById('discover-btn');
  if (btn) { btn.disabled = true; btn.textContent = '⏳ Buscando…'; }
  try {
    const r = await fetch('/api/discover', { method: 'POST' });
    const data = await r.json();
    if (data.ok) { await fetchStatus(); if (btn) btn.textContent = '✓ Actualizado'; }
    else { alert(data.error || 'Error al redescubrir'); if (btn) btn.textContent = '🔍 Redescubrir'; }
  } catch { if (btn) btn.textContent = '🔍 Redescubrir'; }
  finally { if (btn) { btn.disabled = false; setTimeout(() => { if(btn) btn.textContent = '🔍 Redescubrir'; }, 3000); } }
}

// ── Clipboard ─────────────────────────────────────────────────────────────────
function copyInput(id, btn) {
  const val = document.getElementById(id)?.value;
  if (!val) return;
  navigator.clipboard.writeText(val).then(() => {
    const o = btn.textContent; btn.textContent = '✓'; btn.classList.add('cp');
    setTimeout(() => { btn.textContent = o; btn.classList.remove('cp'); }, 2000);
  });
}

// ── Init ──────────────────────────────────────────────────────────────────────
fetchStatus();
setInterval(fetchStatus, 10_000);
</script>
</body>
</html>`;
