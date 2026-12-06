import { Router } from 'express';
import type { Request, Response } from 'express';
import crypto from 'crypto';
import { login, listCameras } from './lollipop.ts';
import { saveSession, createAuthCode, redeemAuthCode, createAccessToken } from './store.ts';

export const oauthRouter = Router();

const LOGIN_PAGE = `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Lollipop — Vincular con Google Home</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: system-ui, -apple-system, sans-serif;
      background: #f5f5f5;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      padding: 20px;
    }
    .card {
      background: white;
      border-radius: 16px;
      padding: 40px 32px;
      max-width: 400px;
      width: 100%;
      box-shadow: 0 4px 24px rgba(0,0,0,.1);
    }
    .logo { font-size: 2.5rem; text-align: center; margin-bottom: 8px; }
    h1 { font-size: 1.3rem; color: #111; text-align: center; margin-bottom: 6px; }
    p { font-size: .9rem; color: #666; text-align: center; margin-bottom: 28px; }
    label { display: block; font-size: .85rem; font-weight: 500; color: #444; margin-bottom: 4px; }
    input {
      width: 100%;
      padding: 11px 14px;
      border: 1px solid #ddd;
      border-radius: 8px;
      font-size: .95rem;
      margin-bottom: 16px;
      transition: border-color .15s;
    }
    input:focus { outline: none; border-color: #4285f4; }
    button {
      width: 100%;
      padding: 13px;
      background: #4285f4;
      color: white;
      border: none;
      border-radius: 8px;
      font-size: 1rem;
      font-weight: 500;
      cursor: pointer;
      margin-top: 4px;
    }
    button:hover { background: #3367d6; }
    .error {
      background: #fef2f2;
      border: 1px solid #fecaca;
      color: #b91c1c;
      padding: 10px 14px;
      border-radius: 8px;
      font-size: .9rem;
      margin-bottom: 16px;
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="logo">🍭</div>
    <h1>Vincular cámara Lollipop</h1>
    <p>Ingresá tus credenciales de la app Lollipop para conectarla con Google Home</p>
    __ERROR__
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="client_id" value="__CLIENT_ID__">
      <input type="hidden" name="redirect_uri" value="__REDIRECT_URI__">
      <input type="hidden" name="state" value="__STATE__">
      <label>Email</label>
      <input type="email" name="email" placeholder="tu@email.com" required autocomplete="email">
      <label>Contraseña</label>
      <input type="password" name="password" placeholder="••••••••" required autocomplete="current-password">
      <button type="submit">Vincular cuenta</button>
    </form>
  </div>
</body>
</html>`;

function loginPage(params: Record<string, string>, error = ''): string {
  const errorHtml = error
    ? `<div class="error">${error}</div>`
    : '';
  return LOGIN_PAGE
    .replace('__ERROR__', errorHtml)
    .replace('__CLIENT_ID__', escHtml(params['client_id'] ?? ''))
    .replace('__REDIRECT_URI__', escHtml(params['redirect_uri'] ?? ''))
    .replace('__STATE__', escHtml(params['state'] ?? ''));
}

function escHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Step 1: Google redirects the user here
oauthRouter.get('/authorize', (req: Request, res: Response) => {
  res.send(loginPage(req.query as Record<string, string>));
});

// Step 2: User submits Lollipop credentials
oauthRouter.post('/authorize', async (req: Request, res: Response) => {
  const { email, password, redirect_uri, state } = req.body as Record<string, string>;
  if (!email || !password || !redirect_uri) {
    return res.status(400).send('Missing required fields');
  }

  try {
    const installationId = crypto.randomUUID();
    const sessionToken = await login(email, password, installationId);
    const cameras = await listCameras(sessionToken, installationId);

    const userId = Buffer.from(email.toLowerCase()).toString('base64url');
    saveSession(userId, { lollipopToken: sessionToken, installationId, cameras, cachedAt: Date.now() });

    const code = createAuthCode(userId);
    const redirectUrl = new URL(redirect_uri);
    redirectUrl.searchParams.set('code', code);
    if (state) redirectUrl.searchParams.set('state', state);

    res.redirect(redirectUrl.toString());
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    let display = 'Error al conectar con Lollipop. Intentá de nuevo.';
    if (msg.includes('OTP_REQUIRED')) {
      display = 'Se requiere verificación por email. Revisá tu casilla y volvé a intentar en un momento.';
    } else if (msg.includes('Login failed')) {
      display = 'Email o contraseña incorrectos.';
    }
    res.status(400).send(loginPage(req.body as Record<string, string>, display));
  }
});

// Step 3: Google exchanges the auth code for a token
oauthRouter.post('/token', (req: Request, res: Response) => {
  const { grant_type, code, refresh_token } = req.body as Record<string, string>;

  if (grant_type === 'authorization_code') {
    const userId = redeemAuthCode(code);
    if (!userId) return res.status(400).json({ error: 'invalid_grant' });
    const access_token = createAccessToken(userId);
    // We use long-lived tokens; Google may also store it as refresh_token
    return res.json({ access_token, token_type: 'Bearer', expires_in: 365 * 24 * 3600, refresh_token: access_token });
  }

  if (grant_type === 'refresh_token' && refresh_token) {
    // Token already long-lived, just return it again
    return res.json({ access_token: refresh_token, token_type: 'Bearer', expires_in: 365 * 24 * 3600 });
  }

  return res.status(400).json({ error: 'unsupported_grant_type' });
});
