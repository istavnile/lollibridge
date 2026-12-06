import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import type { Camera } from './lollipop.ts';

const DATA_DIR = process.env.DATA_DIR ?? '/data';
const STORE_PATH = path.join(DATA_DIR, 'store.json');

interface StoredSession {
  lollipopToken: string;
  installationId: string;
  cameras: Camera[];
  cachedAt: number;
}

interface AuthCode {
  userId: string;
  expiresAt: number;
}

interface AccessToken {
  userId: string;
  expiresAt: number;
}

interface StoreData {
  sessions: Record<string, StoredSession>;
  authCodes: Record<string, AuthCode>;
  accessTokens: Record<string, AccessToken>;
}

let data: StoreData = { sessions: {}, authCodes: {}, accessTokens: {} };

function load() {
  try {
    data = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8')) as StoreData;
  } catch { /* first run */ }
}

function persist() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STORE_PATH, JSON.stringify(data, null, 2));
}

load();

export function saveSession(userId: string, s: StoredSession): void {
  data.sessions[userId] = s;
  persist();
}

export function getSession(userId: string): StoredSession | undefined {
  return data.sessions[userId];
}

export function getAllSessions(): Array<{ userId: string } & StoredSession> {
  return Object.entries(data.sessions).map(([userId, s]) => ({ userId, ...s }));
}

/** 10-minute auth code for Google OAuth exchange */
export function createAuthCode(userId: string): string {
  const code = crypto.randomBytes(32).toString('hex');
  data.authCodes[code] = { userId, expiresAt: Date.now() + 10 * 60_000 };
  persist();
  return code;
}

export function redeemAuthCode(code: string): string | null {
  const entry = data.authCodes[code];
  if (!entry || entry.expiresAt < Date.now()) return null;
  delete data.authCodes[code];
  persist();
  return entry.userId;
}

/** Long-lived bearer token (1 year) issued to Google */
export function createAccessToken(userId: string): string {
  const token = crypto.randomBytes(48).toString('hex');
  data.accessTokens[token] = { userId, expiresAt: Date.now() + 365 * 24 * 60 * 60_000 };
  persist();
  return token;
}

export function validateAccessToken(token: string): string | null {
  const entry = data.accessTokens[token];
  if (!entry || entry.expiresAt < Date.now()) return null;
  return entry.userId;
}

/** Refresh camera list in an existing session */
export function updateCameras(userId: string, cameras: Camera[]): void {
  if (!data.sessions[userId]) return;
  data.sessions[userId].cameras = cameras;
  data.sessions[userId].cachedAt = Date.now();
  persist();
}
