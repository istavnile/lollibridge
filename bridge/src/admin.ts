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
<html lang="es" data-theme="dark">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Lollibridge</title>
  <style>
    /* ── Tokens ── */
    :root {
      --radius: 12px;
      --radius-sm: 8px;
      --sidebar-w: 220px;
      --header-h: 56px;
      --transition: .18s ease;
    }

    /* ── Dark theme (default) ── */
    [data-theme="dark"] {
      --bg:        #0d1117;
      --bg2:       #161b22;
      --bg3:       #1f2937;
      --border:    #30363d;
      --text:      #e6edf3;
      --muted:     #8b949e;
      --accent:    #3b82f6;
      --accent-h:  #2563eb;
      --green:     #22c55e;
      --red:       #ef4444;
      --yellow:    #f59e0b;
      --pill-ok-bg:   rgba(34,197,94,.12);
      --pill-ok-fg:   #22c55e;
      --pill-err-bg:  rgba(239,68,68,.12);
      --pill-err-fg:  #ef4444;
      --pill-warn-bg: rgba(245,158,11,.12);
      --pill-warn-fg: #f59e0b;
      --shadow: 0 4px 24px rgba(0,0,0,.4);
    }

    /* ── Light theme ── */
    [data-theme="light"] {
      --bg:        #f6f8fa;
      --bg2:       #ffffff;
      --bg3:       #f0f2f5;
      --border:    #d0d7de;
      --text:      #1f2328;
      --muted:     #656d76;
      --accent:    #0969da;
      --accent-h:  #0550ae;
      --green:     #1a7f37;
      --red:       #d1242f;
      --yellow:    #9a6700;
      --pill-ok-bg:   rgba(26,127,55,.1);
      --pill-ok-fg:   #1a7f37;
      --pill-err-bg:  rgba(209,36,47,.1);
      --pill-err-fg:  #d1242f;
      --pill-warn-bg: rgba(154,103,0,.1);
      --pill-warn-fg: #9a6700;
      --shadow: 0 2px 12px rgba(0,0,0,.08);
    }

    /* ── Reset ── */
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

    body {
      font-family: system-ui, -apple-system, 'Segoe UI', sans-serif;
      background: var(--bg);
      color: var(--text);
      min-height: 100vh;
      transition: background var(--transition), color var(--transition);
    }

    /* ── Layout ── */
    .layout {
      display: flex;
      min-height: 100vh;
    }

    /* ── Sidebar ── */
    .sidebar {
      width: var(--sidebar-w);
      background: var(--bg2);
      border-right: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      position: fixed;
      top: 0; left: 0; bottom: 0;
      z-index: 50;
      transition: transform var(--transition), background var(--transition);
    }
    .sidebar.closed { transform: translateX(calc(-1 * var(--sidebar-w))); }

    .brand {
      display: flex; align-items: center; gap: 10px;
      padding: 18px 16px;
      border-bottom: 1px solid var(--border);
      flex-shrink: 0;
    }
    .brand-emoji { font-size: 1.6rem; }
    .brand-name  { font-size: .95rem; font-weight: 700; line-height: 1.2; }
    .brand-sub   { font-size: .7rem; color: var(--muted); }

    nav { flex: 1; padding: 10px 8px; overflow-y: auto; }
    .nav-link {
      display: flex; align-items: center; gap: 10px;
      padding: 10px 10px;
      border-radius: var(--radius-sm);
      color: var(--muted);
      text-decoration: none;
      font-size: .88rem;
      cursor: pointer;
      border: none; background: none; width: 100%; text-align: left;
      transition: background var(--transition), color var(--transition);
      margin-bottom: 1px;
    }
    .nav-link:hover  { background: var(--bg3); color: var(--text); }
    .nav-link.active { background: var(--bg3); color: var(--text); font-weight: 600; }
    .nav-icon { font-size: 1rem; width: 20px; text-align: center; }

    .sidebar-footer {
      padding: 12px 16px;
      border-top: 1px solid var(--border);
      display: flex; align-items: center; justify-content: space-between;
    }
    .live-dot {
      display: inline-flex; align-items: center; gap: 5px;
      font-size: .72rem; color: var(--muted);
    }
    .dot {
      width: 7px; height: 7px; border-radius: 50%;
      background: var(--green);
      animation: pulse 2.4s infinite;
    }
    @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:.3} }

    /* ── Overlay (mobile) ── */
    .overlay {
      display: none;
      position: fixed; inset: 0;
      background: rgba(0,0,0,.5);
      z-index: 40;
    }
    .overlay.visible { display: block; }

    /* ── Main ── */
    .main {
      flex: 1;
      margin-left: var(--sidebar-w);
      min-width: 0;
      display: flex;
      flex-direction: column;
    }

    /* ── Top bar ── */
    .topbar {
      height: var(--header-h);
      background: var(--bg2);
      border-bottom: 1px solid var(--border);
      display: flex; align-items: center;
      padding: 0 20px;
      gap: 12px;
      position: sticky; top: 0; z-index: 30;
      transition: background var(--transition);
    }
    .topbar-title { font-weight: 700; font-size: 1rem; flex: 1; }
    .topbar-meta  { font-size: .75rem; color: var(--muted); }

    /* Hamburger */
    .hamburger {
      display: none;
      background: none; border: none;
      cursor: pointer; padding: 6px;
      border-radius: 6px;
      color: var(--muted);
      font-size: 1.3rem;
      line-height: 1;
    }
    .hamburger:hover { background: var(--bg3); color: var(--text); }

    /* Theme toggle */
    .theme-toggle {
      background: var(--bg3);
      border: 1px solid var(--border);
      border-radius: 999px;
      padding: 5px 12px;
      cursor: pointer;
      font-size: .78rem;
      color: var(--muted);
      display: flex; align-items: center; gap: 5px;
      transition: all var(--transition);
      white-space: nowrap;
    }
    .theme-toggle:hover { color: var(--text); border-color: var(--accent); }

    /* ── Content ── */
    .content { padding: 24px; flex: 1; }

    .tab-panel { display: none; }
    .tab-panel.active { display: block; }

    /* ── Cards row ── */
    .cards {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 14px;
      margin-bottom: 28px;
    }
    .stat-card {
      background: var(--bg2);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 18px;
      transition: background var(--transition);
    }
    .stat-label { font-size: .72rem; color: var(--muted); text-transform: uppercase; letter-spacing: .07em; margin-bottom: 8px; }
    .stat-value { font-size: 1.6rem; font-weight: 800; line-height: 1; }
    .stat-sub   { font-size: .78rem; color: var(--muted); margin-top: 5px; }

    /* ── Pills ── */
    .pill {
      display: inline-flex; align-items: center; gap: 4px;
      padding: 3px 9px; border-radius: 999px;
      font-size: .75rem; font-weight: 600; white-space: nowrap;
    }
    .pill-ok   { background: var(--pill-ok-bg);   color: var(--pill-ok-fg); }
    .pill-err  { background: var(--pill-err-bg);  color: var(--pill-err-fg); }
    .pill-warn { background: var(--pill-warn-bg); color: var(--pill-warn-fg); }

    /* ── Section ── */
    .section-label {
      font-size: .72rem; font-weight: 700;
      color: var(--muted); text-transform: uppercase; letter-spacing: .08em;
      margin-bottom: 14px;
    }
    .section { margin-bottom: 28px; }

    /* ── Camera grid ── */
    .cam-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
      gap: 14px;
    }
    .cam-card {
      background: var(--bg2);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      overflow: hidden;
      transition: border-color var(--transition), box-shadow var(--transition);
    }
    .cam-card:hover { border-color: var(--accent); box-shadow: var(--shadow); }
    .cam-head {
      padding: 14px 16px;
      display: flex; align-items: flex-start; justify-content: space-between; gap: 8px;
    }
    .cam-name { font-weight: 600; font-size: .9rem; }
    .cam-ip   { font-size: .75rem; color: var(--muted); margin-top: 2px; font-family: monospace; }
    .cam-thumb {
      position: relative; background: #000;
      aspect-ratio: 16/9;
      display: flex; align-items: center; justify-content: center;
      overflow: hidden;
    }
    .cam-thumb-label { color: #555; font-size: .78rem; }
    .play-btn {
      position: absolute;
      width: 46px; height: 46px; border-radius: 50%;
      background: rgba(255,255,255,.12);
      border: 2px solid rgba(255,255,255,.35);
      display: flex; align-items: center; justify-content: center;
      cursor: pointer;
      transition: transform .15s, background .15s;
      backdrop-filter: blur(6px);
    }
    .play-btn:hover { transform: scale(1.08); background: rgba(255,255,255,.22); }
    .play-btn svg { margin-left: 2px; }
    .cam-foot {
      padding: 10px 14px;
      border-top: 1px solid var(--border);
      display: flex; align-items: center; gap: 7px;
    }
    .spacer { flex: 1; }
    /* Details panel inside camera card */
    .cam-details {
      border-top: 1px solid var(--border);
      padding: 12px 14px;
      display: none;
      flex-direction: column;
      gap: 10px;
      background: var(--bg3);
    }
    .cam-details.open { display: flex; }
    .detail-label { font-size: .7rem; color: var(--muted); text-transform: uppercase; letter-spacing: .06em; margin-bottom: 3px; }
    .probe-result {
      padding: 8px 10px;
      border-radius: 6px;
      font-size: .8rem;
      display: none;
    }
    .probe-result.ok  { background: var(--pill-ok-bg);  color: var(--pill-ok-fg);  display: block; }
    .probe-result.err { background: var(--pill-err-bg); color: var(--pill-err-fg); display: block; }

    /* ── Buttons ── */
    .btn {
      display: inline-flex; align-items: center; gap: 5px;
      padding: 7px 13px; border-radius: var(--radius-sm);
      font-size: .82rem; font-weight: 500;
      cursor: pointer; border: none; text-decoration: none;
      transition: all var(--transition); white-space: nowrap;
      min-height: 34px;
    }
    .btn-ghost   { background: var(--bg3); color: var(--text); }
    .btn-ghost:hover { background: var(--border); }
    .btn-primary { background: var(--accent); color: #fff; }
    .btn-primary:hover { background: var(--accent-h); }
    .btn-sm { padding: 5px 10px; font-size: .78rem; min-height: 30px; }

    /* ── Steps / Setup ── */
    .steps { border-radius: var(--radius); overflow: hidden; border: 1px solid var(--border); }
    .step {
      background: var(--bg2);
      padding: 20px 22px;
      display: flex; gap: 14px;
    }
    .step + .step { border-top: 1px solid var(--border); }
    .step-num {
      width: 28px; height: 28px; border-radius: 50%;
      background: var(--accent); color: #fff;
      display: flex; align-items: center; justify-content: center;
      font-size: .78rem; font-weight: 800; flex-shrink: 0; margin-top: 2px;
    }
    .step-num.done { background: var(--green); }
    .step-title { font-weight: 600; margin-bottom: 6px; font-size: .92rem; }
    .step-body  { font-size: .85rem; color: var(--muted); line-height: 1.65; }
    .step-body a { color: var(--accent); }
    .step-body code { background: var(--bg3); padding: 1px 5px; border-radius: 4px; font-size: .82rem; }

    /* ── Copy row ── */
    .copy-row { display: flex; gap: 7px; margin-top: 10px; }
    .copy-input {
      flex: 1; min-width: 0;
      background: var(--bg3);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: 8px 11px;
      color: var(--text);
      font-family: 'SF Mono', 'Fira Code', monospace;
      font-size: .78rem;
      outline: none;
      transition: border-color var(--transition);
    }
    .copy-input:focus { border-color: var(--accent); }
    .copy-btn {
      padding: 8px 12px; border-radius: var(--radius-sm);
      background: var(--bg3); border: 1px solid var(--border);
      color: var(--muted); cursor: pointer; font-size: .78rem;
      white-space: nowrap; transition: all var(--transition);
      min-width: 72px; min-height: 36px;
    }
    .copy-btn:hover   { border-color: var(--accent); color: var(--text); }
    .copy-btn.copied  { border-color: var(--green); color: var(--green); }

    /* ── Modal ── */
    .modal {
      display: none; position: fixed; inset: 0;
      background: rgba(0,0,0,.65);
      z-index: 100;
      align-items: center; justify-content: center;
      padding: 16px;
    }
    .modal.open { display: flex; }
    .modal-box {
      background: var(--bg2);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      width: 100%; max-width: 740px;
      overflow: hidden;
      animation: slideUp .2s ease;
    }
    @keyframes slideUp { from{transform:translateY(20px);opacity:0} to{transform:translateY(0);opacity:1} }
    .modal-head {
      padding: 14px 18px;
      border-bottom: 1px solid var(--border);
      display: flex; align-items: center; justify-content: space-between;
    }
    .modal-title { font-weight: 700; font-size: .95rem; }
    .modal-close {
      background: none; border: none;
      color: var(--muted); cursor: pointer;
      font-size: 1.3rem; line-height: 1; padding: 2px 6px;
      border-radius: 6px;
    }
    .modal-close:hover { background: var(--bg3); color: var(--text); }
    .modal-body { padding: 18px; }
    .modal-video {
      width: 100%; background: #000;
      border-radius: var(--radius-sm);
      aspect-ratio: 16/9; display: block;
    }
    .modal-label { font-size: .72rem; color: var(--muted); margin: 12px 0 4px; }

    /* ── Streams table ── */
    .stream-item {
      background: var(--bg2);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 14px 16px;
    }
    .stream-name { font-weight: 600; margin-bottom: 10px; font-size: .9rem; }

    /* ── Empty state ── */
    .empty {
      padding: 48px 24px;
      text-align: center;
      color: var(--muted);
      font-size: .9rem;
      background: var(--bg2);
      border: 1px dashed var(--border);
      border-radius: var(--radius);
    }
    .empty-icon { font-size: 2.5rem; margin-bottom: 12px; }

    /* ── Responsive: mobile ── */
    @media (max-width: 700px) {
      .hamburger  { display: flex; }
      .main       { margin-left: 0; }
      .topbar     { padding: 0 14px; }
      .content    { padding: 16px; }
      .cards      { grid-template-columns: 1fr; gap: 10px; margin-bottom: 20px; }
      .cam-grid   { grid-template-columns: 1fr; }
      .copy-row   { flex-wrap: wrap; }
      .copy-input { min-width: 100%; }
      .copy-btn   { flex: 1; }
      .topbar-meta { display: none; }
    }
    @media (min-width: 701px) and (max-width: 960px) {
      .cards { grid-template-columns: repeat(2, 1fr); }
    }
  </style>
</head>
<body>

<div class="overlay" id="overlay" onclick="closeSidebar()"></div>

<div class="layout">
  <!-- ── Sidebar ── -->
  <aside class="sidebar" id="sidebar">
    <div class="brand">
      <span class="brand-emoji">🍭</span>
      <div>
        <div class="brand-name">Lollibridge</div>
        <div class="brand-sub">Google Home Connector</div>
      </div>
    </div>
    <nav>
      <button class="nav-link active" onclick="showTab('dashboard')">
        <span class="nav-icon">📊</span> Dashboard
      </button>
      <button class="nav-link" onclick="showTab('cameras')">
        <span class="nav-icon">📷</span> Cámaras
      </button>
      <button class="nav-link" onclick="showTab('setup')">
        <span class="nav-icon">🏠</span> Google Home Setup
      </button>
      <button class="nav-link" onclick="showTab('streams')">
        <span class="nav-icon">📡</span> Streams
      </button>
    </nav>
    <div class="sidebar-footer">
      <span class="live-dot"><span class="dot"></span>Auto-refresh 10s</span>
    </div>
  </aside>

  <!-- ── Main ── -->
  <div class="main">
    <header class="topbar">
      <button class="hamburger" onclick="toggleSidebar()" aria-label="Menú">☰</button>
      <div class="topbar-title" id="topbar-title">Dashboard</div>
      <div class="topbar-meta" id="topbar-meta">Cargando…</div>
      <button class="theme-toggle" onclick="toggleTheme()" id="theme-btn">
        <span id="theme-icon">🌙</span>
        <span id="theme-label">Light</span>
      </button>
    </header>

    <div class="content">

      <!-- ── Dashboard tab ── -->
      <div id="tab-dashboard" class="tab-panel active">

        <!-- Status cards -->
        <div class="cards">
          <div class="stat-card">
            <div class="stat-label">Bridge</div>
            <div class="stat-value">
              <span class="pill pill-ok">✓ Online</span>
            </div>
            <div class="stat-sub" id="bridge-url">—</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">go2rtc</div>
            <div class="stat-value" id="go2rtc-status-wrap">
              <span class="pill pill-warn">Verificando…</span>
            </div>
            <div class="stat-sub" id="go2rtc-sub">—</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Cámaras</div>
            <div class="stat-value" id="cam-count">—</div>
            <div class="stat-sub" id="cam-sub">—</div>
          </div>
        </div>

        <!-- Camera overview -->
        <div class="section">
          <div class="section-label" style="display:flex;align-items:center;justify-content:space-between">
            <span>Cámaras vinculadas</span>
            <button class="btn btn-ghost btn-sm" id="discover-btn" onclick="discoverCameras()">🔍 Redescubrir</button>
          </div>
          <div class="cam-grid" id="cam-grid-overview"></div>
        </div>

        <!-- Quick URLs -->
        <div class="section">
          <div class="section-label">URLs para Google Home</div>
          <div class="steps">
            <div class="step">
              <div class="step-content" style="flex:1">
                <div class="step-title">Webhook URL (fulfillment)</div>
                <div class="copy-row">
                  <input class="copy-input" id="q-webhook" readonly placeholder="Configure BRIDGE_PUBLIC_URL en .env">
                  <button class="copy-btn" onclick="copyVal('q-webhook',this)">Copiar</button>
                </div>
              </div>
            </div>
            <div class="step">
              <div class="step-content" style="flex:1">
                <div class="step-title">Authorization URL</div>
                <div class="copy-row">
                  <input class="copy-input" id="q-auth" readonly placeholder="—">
                  <button class="copy-btn" onclick="copyVal('q-auth',this)">Copiar</button>
                </div>
              </div>
            </div>
            <div class="step">
              <div class="step-content" style="flex:1">
                <div class="step-title">Token URL</div>
                <div class="copy-row">
                  <input class="copy-input" id="q-token" readonly placeholder="—">
                  <button class="copy-btn" onclick="copyVal('q-token',this)">Copiar</button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- ── Cameras tab ── -->
      <div id="tab-cameras" class="tab-panel">
        <div class="cam-grid" id="cam-grid-full"></div>
      </div>

      <!-- ── Setup tab ── -->
      <div id="tab-setup" class="tab-panel">
        <div class="section">
          <div class="section-label">Pasos de configuración</div>
          <div class="steps">

            <div class="step">
              <div class="step-num">1</div>
              <div>
                <div class="step-title">Crear proyecto en Google Home Developer Console</div>
                <div class="step-body">
                  Andá a <a href="https://console.home.google.com" target="_blank">console.home.google.com</a> →
                  <strong>Add project</strong> → elegí <strong>Smart Home</strong> como tipo de acción.<br><br>
                  En <em>Develop → Actions</em>, configurá el <strong>Fulfillment URL</strong>:
                </div>
                <div class="copy-row">
                  <input class="copy-input" id="s-webhook" readonly placeholder="Configure BRIDGE_PUBLIC_URL">
                  <button class="copy-btn" onclick="copyVal('s-webhook',this)">Copiar</button>
                </div>
              </div>
            </div>

            <div class="step">
              <div class="step-num">2</div>
              <div>
                <div class="step-title">Configurar Account Linking (OAuth 2.0)</div>
                <div class="step-body">
                  En <em>Develop → Account linking</em> → <strong>OAuth</strong> →
                  <strong>Authorization code</strong>.<br><br>
                  Usá el <code>GOOGLE_CLIENT_ID</code> y <code>GOOGLE_CLIENT_SECRET</code> de tu <code>.env</code>
                  como Client ID y Client Secret, y estas URLs:
                </div>
                <div style="display:flex;flex-direction:column;gap:9px;margin-top:10px">
                  <div>
                    <div style="font-size:.72rem;color:var(--muted);margin-bottom:4px">Authorization URL</div>
                    <div class="copy-row">
                      <input class="copy-input" id="s-auth" readonly placeholder="—">
                      <button class="copy-btn" onclick="copyVal('s-auth',this)">Copiar</button>
                    </div>
                  </div>
                  <div>
                    <div style="font-size:.72rem;color:var(--muted);margin-bottom:4px">Token Exchange URL</div>
                    <div class="copy-row">
                      <input class="copy-input" id="s-token" readonly placeholder="—">
                      <button class="copy-btn" onclick="copyVal('s-token',this)">Copiar</button>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <div class="step">
              <div class="step-num">3</div>
              <div>
                <div class="step-title">Port forwarding del router (necesario en VPS)</div>
                <div class="step-body">
                  En tu router de casa, creá una regla de <strong>port forwarding</strong>:<br>
                  <code>TCP externo 554 → IP interna de la cámara : 554</code><br><br>
                  Luego configurá en <code>.env</code>:<br>
                  <code>CAMERA_PUBLIC_HOST=tu-ip-publica-o-ddns</code><br>
                  <code>CAMERA_RTSP_PORT=554</code><br><br>
                  Alternativa más segura: VPN WireGuard entre tu router y el VPS.
                </div>
              </div>
            </div>

            <div class="step">
              <div class="step-num">4</div>
              <div>
                <div class="step-title">Vincular cuenta desde la app Google Home</div>
                <div class="step-body">
                  En Google Home app: <strong>+</strong> → <em>Configurar dispositivo</em> →
                  <em>Compatible con Google</em> → buscá tu proyecto por nombre.<br><br>
                  Iniciá sesión con tus credenciales de Lollipop. Las cámaras aparecerán automáticamente.
                </div>
              </div>
            </div>

            <div class="step">
              <div class="step-num done">✓</div>
              <div>
                <div class="step-title">¡Listo! Podés ver la cámara desde Google Home</div>
                <div class="step-body">
                  Decile a Google: <em>"Ok Google, mostrame la cámara Lollipop"</em><br>
                  o tocá la cámara en la app para ver el stream en vivo.
                </div>
              </div>
            </div>

          </div>
        </div>
      </div>

      <!-- ── Streams tab ── -->
      <div id="tab-streams" class="tab-panel">
        <div class="section">
          <div class="section-label">URLs de stream HLS</div>
          <div id="stream-list" style="display:flex;flex-direction:column;gap:12px"></div>
        </div>
      </div>

    </div><!-- /content -->
  </div><!-- /main -->
</div><!-- /layout -->

<!-- ── Video modal ── -->
<div class="modal" id="video-modal">
  <div class="modal-box">
    <div class="modal-head">
      <span class="modal-title" id="modal-title">Stream</span>
      <button class="modal-close" onclick="closeModal()">✕</button>
    </div>
    <div class="modal-body">
      <video id="modal-video" class="modal-video" controls autoplay muted playsinline></video>
      <div class="modal-label">URL del stream</div>
      <div class="copy-row">
        <input class="copy-input" id="modal-url" readonly>
        <button class="copy-btn" onclick="copyVal('modal-url',this)">Copiar</button>
      </div>
    </div>
  </div>
</div>

<script>
// ── HLS.js ────────────────────────────────────────────────────────────────────
const s = document.createElement('script');
s.src = 'https://cdn.jsdelivr.net/npm/hls.js@latest/dist/hls.min.js';
document.head.appendChild(s);

// ── Theme ─────────────────────────────────────────────────────────────────────
const root = document.documentElement;
let theme = localStorage.getItem('theme') ||
  (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');

function applyTheme(t) {
  theme = t;
  root.setAttribute('data-theme', t);
  localStorage.setItem('theme', t);
  const icon  = document.getElementById('theme-icon');
  const label = document.getElementById('theme-label');
  if (t === 'dark')  { icon.textContent = '🌙'; label.textContent = 'Light'; }
  else               { icon.textContent = '☀️'; label.textContent = 'Dark'; }
}

function toggleTheme() { applyTheme(theme === 'dark' ? 'light' : 'dark'); }
applyTheme(theme);

// ── Sidebar (mobile) ──────────────────────────────────────────────────────────
function toggleSidebar() {
  const sb = document.getElementById('sidebar');
  const ov = document.getElementById('overlay');
  sb.classList.toggle('closed');
  ov.classList.toggle('visible');
}
function closeSidebar() {
  document.getElementById('sidebar').classList.add('closed');
  document.getElementById('overlay').classList.remove('visible');
}
// Start closed on mobile
if (window.innerWidth <= 700) document.getElementById('sidebar').classList.add('closed');
window.addEventListener('resize', () => {
  if (window.innerWidth > 700) {
    document.getElementById('sidebar').classList.remove('closed');
    document.getElementById('overlay').classList.remove('visible');
  } else {
    document.getElementById('sidebar').classList.add('closed');
  }
});

// ── Tabs ──────────────────────────────────────────────────────────────────────
const TAB_TITLES = { dashboard:'Dashboard', cameras:'Cámaras', setup:'Google Home Setup', streams:'Streams' };
let activeTab = 'dashboard';

function showTab(tab) {
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('.nav-link').forEach(a => a.classList.remove('active'));
  document.getElementById('tab-' + tab).classList.add('active');
  document.querySelectorAll('.nav-link')
    [Object.keys(TAB_TITLES).indexOf(tab)]?.classList.add('active');
  document.getElementById('topbar-title').textContent = TAB_TITLES[tab] || tab;
  activeTab = tab;
  if (window.innerWidth <= 700) closeSidebar();
  if (lastStatus) render(lastStatus);
}

// ── Status ────────────────────────────────────────────────────────────────────
let lastStatus = null;
let hls = null;

async function fetchStatus() {
  try {
    const r = await fetch('/api/status');
    lastStatus = await r.json();
    render(lastStatus);
    document.getElementById('topbar-meta').textContent =
      'Actualizado ' + new Date().toLocaleTimeString('es');
  } catch {
    document.getElementById('topbar-meta').textContent = 'Error de conexión';
  }
}

function render(d) {
  // Cards
  document.getElementById('bridge-url').textContent = d.bridge.publicUrl || '(BRIDGE_PUBLIC_URL no configurado)';

  const g2ok = d.go2rtc.ok;
  document.getElementById('go2rtc-status-wrap').innerHTML =
    '<span class="pill ' + (g2ok ? 'pill-ok' : 'pill-err') + '">' +
    (g2ok ? '✓ Conectado' : '✗ Sin conexión') + '</span>';
  document.getElementById('go2rtc-sub').textContent =
    g2ok ? d.go2rtc.streams.length + ' stream(s) registrado(s)' : 'Verificá que go2rtc esté corriendo';

  const online = d.cameras.filter(c => c.online).length;
  document.getElementById('cam-count').textContent = d.cameras.length;
  document.getElementById('cam-sub').textContent =
    online + ' en línea · ' + (d.cameras.length - online) + ' offline';

  // URLs
  fill('q-webhook', d.googleHome.webhookUrl);
  fill('q-auth',    d.googleHome.authorizeUrl);
  fill('q-token',   d.googleHome.tokenUrl);
  fill('s-webhook', d.googleHome.webhookUrl);
  fill('s-auth',    d.googleHome.authorizeUrl);
  fill('s-token',   d.googleHome.tokenUrl);

  renderCamGrid('cam-grid-overview', d.cameras);
  renderCamGrid('cam-grid-full',     d.cameras);
  renderStreamList(d.cameras);
}

function fill(id, val) {
  const el = document.getElementById(id);
  if (el) el.value = val || '';
}

// ── Camera cards ──────────────────────────────────────────────────────────────
function camCardHtml(c) {
  const online = c.online
    ? '<span class="pill pill-ok" style="font-size:.7rem">● Online</span>'
    : '<span class="pill pill-err" style="font-size:.7rem">● Offline</span>';
  const streamPill = c.streamRegistered
    ? '<span class="pill pill-ok" style="font-size:.68rem">stream ✓</span>'
    : '<span class="pill pill-warn" style="font-size:.68rem">stream —</span>';
  const detailsId = 'details-' + c.id;
  const probeId   = 'probe-'   + c.id;
  return \`
<div class="cam-card">
  <div class="cam-head">
    <div>
      <div class="cam-name">\${esc(c.name)}</div>
      <div class="cam-ip">📍 \${esc(c.ip)}\${c.publicHost && c.publicHost !== c.ip ? ' → 🌐 ' + esc(c.publicHost) + ':' + c.rtspPort : ''}</div>
    </div>
    \${online}
  </div>
  <div class="cam-thumb">
    <div class="cam-thumb-label">Vista previa</div>
    <div class="play-btn" onclick="openStream('\${esc(c.id)}','\${esc(c.name)}','\${esc(c.hlsUrl)}')" title="Ver stream">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="white"><path d="M8 5v14l11-7z"/></svg>
    </div>
  </div>
  <div class="cam-foot">
    \${streamPill}
    <div class="spacer"></div>
    <button class="btn btn-ghost btn-sm" onclick="toggleDetails('\${esc(c.id)}')">🔧 Detalles</button>
    <button class="btn btn-ghost btn-sm" onclick="openStream('\${esc(c.id)}','\${esc(c.name)}','\${esc(c.hlsUrl)}')">▶ Stream</button>
  </div>
  <div class="cam-details" id="\${detailsId}">
    <div>
      <div class="detail-label">IP local</div>
      <div class="copy-row" style="margin-top:4px">
        <input class="copy-input" id="ip-\${esc(c.id)}" value="\${esc(c.ip)}" readonly>
        <button class="copy-btn" onclick="copyVal('ip-\${esc(c.id)}',this)">Copiar</button>
      </div>
    </div>
    <div>
      <div class="detail-label">URL RTSP (password parcialmente oculto)</div>
      <div class="copy-row" style="margin-top:4px">
        <input class="copy-input" id="rtsp-\${esc(c.id)}" value="\${esc(c.rtspUrl || '—')}" readonly>
        <button class="copy-btn" onclick="copyVal('rtsp-\${esc(c.id)}',this)">Copiar</button>
      </div>
    </div>
    <div>
      <div class="detail-label">URL HLS</div>
      <div class="copy-row" style="margin-top:4px">
        <input class="copy-input" id="hls2-\${esc(c.id)}" value="\${esc(c.hlsUrl)}" readonly>
        <button class="copy-btn" onclick="copyVal('hls2-\${esc(c.id)}',this)">Copiar</button>
      </div>
    </div>
    <div id="\${probeId}"></div>
    <button class="btn btn-primary btn-sm" style="align-self:flex-start" onclick="probeCamera('\${esc(c.id)}','\${probeId}',this)">
      🔌 Probar conexión RTSP
    </button>
  </div>
</div>\`;
}

function renderCamGrid(id, cameras) {
  const el = document.getElementById(id);
  if (!el) return;
  el.innerHTML = cameras.length
    ? cameras.map(camCardHtml).join('')
    : '<div class="empty"><div class="empty-icon">📷</div>No hay cámaras vinculadas.<br>Vinculá tu cuenta de Lollipop desde Google Home.</div>';
}

function renderStreamList(cameras) {
  const el = document.getElementById('stream-list');
  if (!el) return;
  el.innerHTML = cameras.length
    ? cameras.map(c => \`
<div class="stream-item">
  <div class="stream-name">\${esc(c.name)} \${c.online ? '<span class="pill pill-ok" style="font-size:.7rem">Online</span>' : '<span class="pill pill-err" style="font-size:.7rem">Offline</span>'}</div>
  <div class="copy-row">
    <input class="copy-input" id="hls-\${c.id}" value="\${esc(c.hlsUrl)}" readonly>
    <button class="copy-btn" onclick="copyVal('hls-\${c.id}',this)">Copiar</button>
    <button class="btn btn-primary btn-sm" onclick="openStream('\${esc(c.id)}','\${esc(c.name)}','\${esc(c.hlsUrl)}')">▶ Play</button>
  </div>
</div>\`).join('')
    : '<div class="empty"><div class="empty-icon">📡</div>No hay streams todavía.</div>';
}

// ── Video modal ───────────────────────────────────────────────────────────────
function openStream(id, name, url) {
  document.getElementById('modal-title').textContent = name;
  document.getElementById('modal-url').value = url;
  document.getElementById('video-modal').classList.add('open');
  const video = document.getElementById('modal-video');
  if (hls) { hls.destroy(); hls = null; }
  if (typeof Hls !== 'undefined' && Hls.isSupported()) {
    hls = new Hls({ enableWorker: true });
    hls.loadSource(url);
    hls.attachMedia(video);
    hls.on(Hls.Events.MANIFEST_PARSED, () => video.play().catch(() => {}));
    hls.on(Hls.Events.ERROR, (_, data) => {
      if (data.fatal) {
        video.parentElement.insertAdjacentHTML('afterend',
          '<p style="color:var(--red);font-size:.82rem;margin-top:8px">Error al cargar el stream. Verificá que go2rtc tenga acceso a la cámara y que el port forwarding esté configurado.</p>');
      }
    });
  } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
    video.src = url;
    video.play().catch(() => {});
  } else {
    video.outerHTML = '<div style="aspect-ratio:16/9;background:#000;display:flex;align-items:center;justify-content:center;color:#666;font-size:.85rem;border-radius:8px">Tu navegador no soporta HLS. Probá con Safari.</div>';
  }
}

function closeModal() {
  document.getElementById('video-modal').classList.remove('open');
  if (hls) { hls.destroy(); hls = null; }
  const v = document.getElementById('modal-video');
  v.pause(); v.src = '';
}

// ── Details panel ─────────────────────────────────────────────────────────────
function toggleDetails(cameraId) {
  const el = document.getElementById('details-' + cameraId);
  el?.classList.toggle('open');
}

// ── Probe RTSP connection ──────────────────────────────────────────────────────
async function probeCamera(cameraId, probeId, btn) {
  const resultEl = document.getElementById(probeId);
  btn.disabled = true;
  btn.textContent = '⏳ Probando (3s)…';
  if (resultEl) { resultEl.className = 'probe-result'; resultEl.textContent = ''; }

  try {
    const r = await fetch('/api/probe/' + cameraId, { method: 'POST' });
    const data = await r.json();
    if (resultEl) {
      resultEl.className = 'probe-result ' + (data.ok ? 'ok' : 'err');
      resultEl.textContent = data.ok ? '✓ ' + data.message : '✗ ' + data.error;
    }
  } catch (e) {
    if (resultEl) {
      resultEl.className = 'probe-result err';
      resultEl.textContent = '✗ Error de red: ' + e;
    }
  } finally {
    btn.disabled = false;
    btn.textContent = '🔌 Probar conexión RTSP';
  }
}

// ── Discover cameras ──────────────────────────────────────────────────────────
async function discoverCameras() {
  const btn = document.getElementById('discover-btn');
  if (btn) { btn.disabled = true; btn.textContent = '⏳ Buscando…'; }
  try {
    const r = await fetch('/api/discover', { method: 'POST' });
    const data = await r.json();
    if (data.ok) {
      await fetchStatus();
      if (btn) btn.textContent = '✓ Actualizado';
    } else {
      alert(data.error || 'Error al redescubrir cámaras');
      if (btn) btn.textContent = '🔍 Redescubrir';
    }
  } catch {
    if (btn) btn.textContent = '🔍 Redescubrir';
  } finally {
    if (btn) { btn.disabled = false; setTimeout(() => { if(btn) btn.textContent = '🔍 Redescubrir'; }, 3000); }
  }
}

// ── Clipboard ─────────────────────────────────────────────────────────────────
function copyVal(inputId, btn) {
  const val = document.getElementById(inputId)?.value;
  if (!val) return;
  navigator.clipboard.writeText(val).then(() => {
    const orig = btn.textContent;
    btn.textContent = '✓ Copiado';
    btn.classList.add('copied');
    setTimeout(() => { btn.textContent = orig; btn.classList.remove('copied'); }, 2000);
  });
}

function esc(s) {
  return String(s)
    .replace(/&/g,'&amp;').replace(/"/g,'&quot;')
    .replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

// ── Init ──────────────────────────────────────────────────────────────────────
fetchStatus();
setInterval(fetchStatus, 10_000);
document.getElementById('video-modal').addEventListener('click', e => {
  if (e.target === e.currentTarget) closeModal();
});
</script>
</body>
</html>`;
