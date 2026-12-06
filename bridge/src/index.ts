import express from 'express';
import { oauthRouter } from './oauth.ts';
import { smarthomeRouter, refreshAllSessions } from './smarthome.ts';
import { adminRouter } from './admin.ts';

const PORT = parseInt(process.env.PORT ?? '3000', 10);
const GO2RTC_API = process.env.GO2RTC_API ?? 'http://go2rtc:1984';

const app = express();

app.use(express.json());
app.use(express.urlencoded({ extended: false }));

// Admin dashboard (unauthenticated — VPS access is assumed)
app.use('/', adminRouter);

// Google OAuth2 account linking
app.use('/oauth', oauthRouter);

// Google Smart Home Action webhook
app.use('/smarthome', smarthomeRouter);

// HLS proxy — forwards go2rtc stream when GO2RTC_PUBLIC_URL is not set.
// Google fetches the playlist and segments from this endpoint.
app.get('/hls/:name/index.m3u8', async (req, res) => {
  const { name } = req.params;
  try {
    const up = await fetch(`${GO2RTC_API}/api/stream.m3u8?src=${encodeURIComponent(name)}`);
    if (!up.ok) return res.status(up.status).end();
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.send(await up.text());
  } catch {
    res.status(502).end();
  }
});

// Segment proxy for HLS (go2rtc segment paths)
app.get('/hls/:name/:segment', async (req, res) => {
  const { name, segment } = req.params;
  try {
    const up = await fetch(`${GO2RTC_API}/api/${segment}?src=${encodeURIComponent(name)}`);
    if (!up.ok) return res.status(up.status).end();
    res.setHeader('Content-Type', up.headers.get('content-type') ?? 'video/MP2T');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.send(Buffer.from(await up.arrayBuffer()));
  } catch {
    res.status(502).end();
  }
});

// Health check
app.get('/health', (_req, res) => res.json({ status: 'ok' }));

app.listen(PORT, () => {
  console.log(`[bridge] Listening on :${PORT}`);
  console.log(`[bridge] Admin:    http://localhost:${PORT}/`);
  console.log(`[bridge] OAuth2:   http://localhost:${PORT}/oauth/authorize`);
  console.log(`[bridge] Webhook:  http://localhost:${PORT}/smarthome`);
});

// Refresh camera list every 5 minutes
setInterval(() => {
  refreshAllSessions().catch(err => console.error('[refresh]', err));
}, 5 * 60_000);
