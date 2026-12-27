/**
 * Zero-dependency access control for Billiards Online.
 *
 * When ACCESS_KEY is configured:
 * - Unauthenticated visitors cannot load game assets, APIs, or open WebSockets.
 * - Owners sign in via passcode form -> receive a 30-day HMAC-SHA256 HttpOnly cookie.
 * - Authenticated players can mint 2-hour room-scoped signed invite tokens so friends
 *   open the invite link directly on mobile/WeChat with zero password friction while
 *   never exposing the master ACCESS_KEY.
 * - Includes constant-time secret verification and per-IP brute-force lockout.
 */

import crypto from 'node:crypto';

const COOKIE_NAME = 'billiards_auth';
const OWNER_TTL_SEC = 30 * 24 * 3600; // 30 days
const GUEST_TTL_SEC = 24 * 3600;      // 24 hours
const INVITE_TTL_SEC = 2 * 3600;      // 2 hours
const MAX_TRACKED_IPS = 10_000;
const ESCALATING_BAN_SECS = [15 * 60, 2 * 3600, 24 * 3600]; // 15m -> 2h -> 24h

function isLoopbackAddr(ip) {
  return !ip || ip === 'unknown' || ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

export function normalizeIp(ip) {
  if (!ip || typeof ip !== 'string') return 'unknown';
  const trimmed = ip.trim();
  if (trimmed.startsWith('::ffff:')) return trimmed.slice(7);
  return trimmed;
}

function sha256(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest();
}

function hmacSign(secretKey, data) {
  return crypto.createHmac('sha256', secretKey).update(data, 'utf8').digest('base64url');
}

function timingSafeStrEqual(a, b) {
  const ba = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

export class AuthGuard {
  constructor({
    accessKey = '',
    cookiePath = '/',
    maxFailPerWindow = 5,
    failWindowMs = 10 * 60_000,
    banDurationsSec = ESCALATING_BAN_SECS,
    allowLoopbackBan = false,
    onBan = null,
  } = {}) {
    this.accessKey = String(accessKey || '').trim();
    this.enabled = this.accessKey.length > 0;
    this.cookiePath = cookiePath || '/';
    this.maxFailPerWindow = maxFailPerWindow;
    this.failWindowMs = failWindowMs;
    this.banDurationsSec = banDurationsSec;
    this.allowLoopbackBan = allowLoopbackBan;
    this.onBan = onBan;

    // Derive signing secret from ACCESS_KEY so rotating ACCESS_KEY invalidates all tokens
    this._keyDigest = this.enabled ? sha256(this.accessKey) : null;
    this._signingKey = this.enabled
      ? crypto.createHmac('sha256', this._keyDigest).update('billiards-auth-v1').digest()
      : null;

    this._failMap = new Map(); // ip -> number[] timestamps
    this._banMap = new Map();  // ip -> { untilMs, offenses, reason }
    this._pruneTimer = setInterval(() => this._pruneFailures(), 5 * 60_000);
    this._pruneTimer.unref?.();
  }

  dispose() {
    clearInterval(this._pruneTimer);
    this._failMap.clear();
    this._banMap.clear();
  }

  _pruneFailures() {
    const now = Date.now();
    const cutoff = now - this.failWindowMs;
    for (const [ip, arr] of this._failMap.entries()) {
      const kept = arr.filter((t) => t > cutoff);
      if (kept.length === 0) this._failMap.delete(ip);
      else this._failMap.set(ip, kept);
    }
    // Keep offense count for 48h after ban expiry for escalation, then evict
    const staleCutoff = now - 48 * 3600_000;
    for (const [ip, rec] of this._banMap.entries()) {
      if (rec.untilMs < staleCutoff) this._banMap.delete(ip);
    }
  }

  _enforceMapCap(map) {
    if (map.size < MAX_TRACKED_IPS) return;
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }

  getBanInfo(rawIp) {
    const ip = normalizeIp(rawIp);
    const rec = this._banMap.get(ip);
    if (!rec) return null;
    const remainMs = rec.untilMs - Date.now();
    if (remainMs <= 0) return null;
    return {
      ip,
      remainSec: Math.ceil(remainMs / 1000),
      offenses: rec.offenses,
      reason: rec.reason,
    };
  }

  isBanned(rawIp) {
    return this.getBanInfo(rawIp) !== null;
  }

  isLockedOut(rawIp) {
    return this.isBanned(rawIp);
  }

  /**
   * Record abuse strike(s) against an IP; auto-bans with escalating TTL once threshold reached.
   * Returns ban metadata if a ban was triggered on this call, else null.
   */
  recordFailure(rawIp, reason = 'auth_fail', weight = 1) {
    const ip = normalizeIp(rawIp);
    if (!this.allowLoopbackBan && isLoopbackAddr(ip)) return null;

    const now = Date.now();
    const cutoff = now - this.failWindowMs;
    const arr = (this._failMap.get(ip) || []).filter((t) => t > cutoff);
    const count = Math.max(1, Math.min(10, weight));
    for (let i = 0; i < count; i++) arr.push(now);

    if (arr.length >= this.maxFailPerWindow) {
      this._failMap.delete(ip);
      const prev = this._banMap.get(ip);
      const offenses = (prev ? prev.offenses : 0) + 1;
      const durIdx = Math.min(offenses - 1, this.banDurationsSec.length - 1);
      const durationSec = this.banDurationsSec[durIdx];
      const untilMs = now + durationSec * 1000;

      this._enforceMapCap(this._banMap);
      this._banMap.set(ip, { untilMs, offenses, reason });

      const banEvent = { ip, durationSec, offenses, reason };
      console.warn(
        `[SECURITY][BAN] ip=${ip} durationSec=${durationSec} offense=${offenses} reason=${reason}`
      );
      this.onBan?.(banEvent);
      return banEvent;
    }

    this._enforceMapCap(this._failMap);
    this._failMap.set(ip, arr);
    return null;
  }

  clearFailures(rawIp) {
    this._failMap.delete(normalizeIp(rawIp));
  }

  verifyPasscode(candidate) {
    if (!this.enabled) return true;
    if (typeof candidate !== 'string' || !candidate.trim()) return false;
    const candDigest = sha256(candidate.trim());
    return crypto.timingSafeEqual(candDigest, this._keyDigest);
  }

  mintSessionCookie(role = 'owner', isSecure = true) {
    const ttl = role === 'owner' ? OWNER_TTL_SEC : GUEST_TTL_SEC;
    const exp = Math.floor(Date.now() / 1000) + ttl;
    const payload = `${role}.${exp}`;
    const sig = hmacSign(this._signingKey, `sess:${payload}`);
    const token = `${payload}.${sig}`;

    const attrs = [
      `${COOKIE_NAME}=${token}`,
      `Path=${this.cookiePath}`,
      `Max-Age=${ttl}`,
      'HttpOnly',
      'SameSite=Lax',
    ];
    if (isSecure) attrs.push('Secure');
    return attrs.join('; ');
  }

  verifySessionRequest(req) {
    if (!this.enabled) return { ok: true, role: 'owner' };
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[COOKIE_NAME];
    if (!token || typeof token !== 'string') return { ok: false };

    const parts = token.split('.');
    if (parts.length !== 3) return { ok: false };
    const [role, expStr, sig] = parts;
    if (role !== 'owner' && role !== 'guest') return { ok: false };

    const exp = Number(expStr);
    if (!Number.isInteger(exp) || exp <= Math.floor(Date.now() / 1000)) {
      return { ok: false };
    }
    const expected = hmacSign(this._signingKey, `sess:${role}.${expStr}`);
    if (!timingSafeStrEqual(sig, expected)) return { ok: false };
    return { ok: true, role, exp };
  }

  mintInviteToken(roomCode) {
    if (!this.enabled) return null;
    const cleanRoom = String(roomCode || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
    if (!cleanRoom) return null;
    const exp = Math.floor(Date.now() / 1000) + INVITE_TTL_SEC;
    const sig = hmacSign(this._signingKey, `invite:${cleanRoom}:${exp}`);
    return {
      token: `${exp}.${sig}`,
      expiresInSec: INVITE_TTL_SEC,
    };
  }

  verifyInviteToken(roomCode, inviteToken) {
    if (!this.enabled) return true;
    if (typeof inviteToken !== 'string') return false;
    const cleanRoom = String(roomCode || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
    if (!cleanRoom) return false;
    const parts = inviteToken.split('.');
    if (parts.length !== 2) return false;
    const [expStr, sig] = parts;
    const exp = Number(expStr);
    if (!Number.isInteger(exp) || exp <= Math.floor(Date.now() / 1000)) return false;

    const expected = hmacSign(this._signingKey, `invite:${cleanRoom}:${expStr}`);
    return timingSafeStrEqual(sig, expected);
  }
}

export function renderLoginGateHtml({ error = '', room = '' } = {}) {
  const safeRoom = String(room || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  const safeErr = error
    ? `<div class="err">${String(error).replace(/[<>&"]/g, '')}</div>`
    : '';
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <meta name="robots" content="noindex, nofollow" />
  <title>卓球在线 · 访问验证</title>
  <link rel="icon" type="image/svg+xml" href="./icon.svg" />
  <link rel="apple-touch-icon" sizes="180x180" href="./apple-touch-icon.png" />
  <link rel="stylesheet" href="./auth/gate.css" />
</head>
<body>
  <main class="gate-card">
    <img src="./icon.svg" alt="8-ball" class="gate-icon" />
    <h1>卓球在线</h1>
    <p class="gate-sub">私密好友台球厅 · 请输入访问口令进入</p>
    ${safeErr}
    <form method="POST" action="./auth/login" class="gate-form">
      <input type="hidden" name="room" value="${safeRoom}" />
      <input type="password" name="key" placeholder="输入访问口令" autocomplete="current-password" required autofocus />
      <button type="submit">验证进入</button>
    </form>
    <p class="gate-tip">通过验证后本设备 30 天免输口令；好友也可通过你分享的限时邀请链接直接免密进房。</p>
  </main>
</body>
</html>`;
}

export const GATE_CSS = `*{box-sizing:border-box}
html,body{margin:0;padding:0;width:100%;height:100%;background:radial-gradient(circle at 50% 40%,#15242d 0%,#090e13 75%);color:#eef3f7;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;display:flex;align-items:center;justify-content:center}
.gate-card{width:min(360px,90vw);padding:28px 24px;border-radius:18px;background:rgba(16,24,32,.95);border:1px solid rgba(216,178,90,.38);box-shadow:0 22px 55px rgba(0,0,0,.65);text-align:center}
.gate-icon{width:54px;height:54px;border-radius:14px;margin-bottom:8px}
h1{margin:0 0 6px;font-size:21px}
.gate-sub{margin:0 0 18px;font-size:13px;color:#93a4b5}
.err{margin:0 0 14px;padding:9px 12px;border-radius:10px;background:rgba(239,68,68,.16);border:1px solid rgba(248,113,113,.45);color:#fecaca;font-size:13px;font-weight:600}
.gate-form{display:flex;flex-direction:column;gap:10px}
.gate-form input[type=password]{width:100%;padding:11px 13px;border-radius:10px;border:1px solid rgba(255,255,255,.15);background:rgba(255,255,255,.07);color:#fff;font-size:15px;outline:none}
.gate-form input[type=password]:focus{border-color:#f5d482}
.gate-form button{padding:11px;border-radius:10px;border:none;background:linear-gradient(135deg,#22c55e,#15803d);color:#fff;font-size:15px;font-weight:700;cursor:pointer}
.gate-tip{margin:16px 0 0;font-size:11.5px;line-height:1.5;color:#8092a3}`;
