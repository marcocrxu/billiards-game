/**
 * HTTP static file server + REST status API + WebSocket multiplayer server.
 * Zero external dependencies — starts instantaneously with Node.js >= 18.
 */

import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, extractClientIp } from './ws.js';
import { RoomManager } from './rooms.js';
import { AuthGuard, GATE_CSS, renderLoginGateHtml } from './auth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');
const SHARED_DIR = path.join(PROJECT_ROOT, 'shared');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

const SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'X-Robots-Tag': 'noindex, nofollow',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'",
});

function sendJson(res, statusCode, data, method = 'GET') {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(method === 'HEAD' ? undefined : body);
}

async function serveStaticFile(reqPath, res, method = 'GET', onTraversal = null) {
  let baseDir = PUBLIC_DIR;
  let relPath = reqPath;

  if (reqPath.startsWith('/shared/')) {
    baseDir = SHARED_DIR;
    relPath = reqPath.slice('/shared/'.length);
  } else {
    relPath = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
  }

  let decoded;
  try {
    decoded = decodeURIComponent(relPath);
  } catch {
    res.writeHead(400, SECURITY_HEADERS);
    res.end('Bad Request');
    return;
  }

  const fullPath = path.resolve(baseDir, decoded);
  if (!fullPath.startsWith(baseDir + path.sep) && fullPath !== baseDir) {
    onTraversal?.();
    res.writeHead(403, SECURITY_HEADERS);
    res.end('Forbidden');
    return;
  }

  try {
    const stat = await fs.stat(fullPath);
    if (!stat.isFile()) {
      res.writeHead(404, SECURITY_HEADERS);
      res.end('Not Found');
      return;
    }
    const ext = path.extname(fullPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const data = await fs.readFile(fullPath);
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': contentType,
      'Content-Length': data.length,
      'Cache-Control': 'no-cache',
    });
    res.end(method === 'HEAD' ? undefined : data);
  } catch (err) {
    if (err.code === 'ENOENT') {
      res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    } else {
      res.writeHead(500, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Internal Server Error');
    }
  }
}

function readSmallBody(req, maxBytes = 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.destroy();
        reject(new Error('BODY_TOO_LARGE'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function isRequestHttps(req, trustProxy) {
  if (req.socket?.encrypted) return true;
  if (trustProxy && (req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https') return true;
  return false;
}

const PUBLIC_WHEN_LOCKED = new Set([
  '/icon.svg',
  '/apple-touch-icon.png',
  '/manifest.json',
]);

export function createBilliardsServer({
  host = process.env.HOST || '127.0.0.1',
  port = Number(process.env.PORT ?? 3800),
  trustProxy = process.env.TRUST_PROXY === '1',
  accessKey = process.env.ACCESS_KEY || '',
  cookiePath = process.env.COOKIE_PATH || '/',
  allowedOrigins = process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean)
    : null,
  maxRooms = Number(process.env.MAX_ROOMS ?? 25),
  maxConnections = Number(process.env.MAX_CONNECTIONS ?? 60),
  reconnectGraceMs,
  maxConnectionsPerIp,
  maxJoinPerMin,
  maxFailPerWindow,
  banDurationsSec,
  allowLoopbackBan = false,
} = {}) {
  const auth = new AuthGuard({
    accessKey,
    cookiePath,
    allowLoopbackBan,
    ...(maxFailPerWindow !== undefined ? { maxFailPerWindow } : {}),
    ...(banDurationsSec !== undefined ? { banDurationsSec } : {}),
  });

  const roomManager = new RoomManager({
    maxRooms,
    onAbuse: (ip, reason, weight) => auth.recordFailure(ip, reason, weight),
    ...(reconnectGraceMs !== undefined ? { reconnectGraceMs } : {}),
    ...(maxJoinPerMin !== undefined ? { maxJoinPerMin } : {}),
  });

  const httpServer = http.createServer(async (req, res) => {
    let urlObj;
    try {
      urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    } catch {
      res.writeHead(400, SECURITY_HEADERS);
      res.end('Bad Request');
      return;
    }
    const pathname = urlObj.pathname;
    const clientIp = extractClientIp(req, trustProxy);
    const isHttps = isRequestHttps(req, trustProxy);
    const redirectBase = cookiePath.endsWith('/') ? cookiePath : `${cookiePath}/`;

    // Drop banned IPs immediately with minimal CPU
    const banInfo = auth.getBanInfo(clientIp);
    if (banInfo) {
      res.writeHead(403, {
        ...SECURITY_HEADERS,
        Connection: 'close',
        'Retry-After': String(banInfo.remainSec),
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end('Forbidden: IP temporarily banned');
      return;
    }

    // Always-open minimal liveness endpoint (no internal stats leaked)
    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/health') {
      sendJson(res, 200, { ok: true }, req.method);
      return;
    }

    // Login gate stylesheet (strict CSP style-src 'self', zero inline styles)
    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/auth/gate.css') {
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/css; charset=utf-8',
        'Cache-Control': 'public, max-age=300',
      });
      res.end(req.method === 'HEAD' ? undefined : GATE_CSS);
      return;
    }

    // Passcode login endpoint (rate-limited + constant-time check + brute-force lockout)
    if (req.method === 'POST' && pathname === '/auth/login') {
      if (!auth.enabled) {
        res.writeHead(303, { ...SECURITY_HEADERS, Location: redirectBase });
        res.end();
        return;
      }
      if (auth.isLockedOut(clientIp)) {
        res.writeHead(429, {
          ...SECURITY_HEADERS,
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(renderLoginGateHtml({ error: '尝试次数过多，请 10 分钟后再试' }));
        return;
      }

      let rawBody = '';
      try {
        rawBody = await readSmallBody(req, 1024);
      } catch {
        res.writeHead(413, SECURITY_HEADERS);
        res.end('Payload Too Large');
        return;
      }

      const form = new URLSearchParams(rawBody);
      const key = form.get('key') || '';
      const room = (form.get('room') || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);

      if (auth.verifyPasscode(key)) {
        auth.clearFailures(clientIp);
        const target = room ? `${redirectBase}?room=${encodeURIComponent(room)}` : redirectBase;
        res.writeHead(303, {
          ...SECURITY_HEADERS,
          'Set-Cookie': auth.mintSessionCookie('owner', isHttps),
          'Cache-Control': 'no-store',
          Location: target,
        });
        res.end();
        return;
      }

      const ban = auth.recordFailure(clientIp, 'bad_passcode', 1);
      if (ban) {
        res.writeHead(403, {
          ...SECURITY_HEADERS,
          Connection: 'close',
          'Retry-After': String(ban.durationSec),
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(renderLoginGateHtml({ error: '多次口令错误，当前 IP 已被封禁' }));
        return;
      }
      res.writeHead(401, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(renderLoginGateHtml({ error: '访问口令不正确，请重试', room }));
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { ...SECURITY_HEADERS, Allow: 'GET, HEAD, POST' });
      res.end('Method Not Allowed');
      return;
    }

    // Enforce authentication when ACCESS_KEY is configured
    if (auth.enabled && !PUBLIC_WHEN_LOCKED.has(pathname)) {
      const session = auth.verifySessionRequest(req);
      if (!session.ok) {
        // Check if friend opened a signed, time-limited room invite link (?room=XXXXXX&invite=...)
        const inviteParam = urlObj.searchParams.get('invite');
        const roomParam = (urlObj.searchParams.get('room') || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);

        if ((pathname === '/' || pathname === '/index.html') && inviteParam && roomParam) {
          if (auth.isLockedOut(clientIp)) {
            res.writeHead(429, {
              ...SECURITY_HEADERS,
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'no-store',
            });
            res.end(renderLoginGateHtml({ error: '尝试次数过多，请稍后再试' }));
            return;
          }
          if (auth.verifyInviteToken(roomParam, inviteParam)) {
            auth.clearFailures(clientIp);
            res.writeHead(302, {
              ...SECURITY_HEADERS,
              'Set-Cookie': auth.mintSessionCookie('guest', isHttps),
              'Cache-Control': 'no-store',
              Location: `${redirectBase}?room=${encodeURIComponent(roomParam)}`,
            });
            res.end();
            return;
          }
          const ban = auth.recordFailure(clientIp, 'bad_invite', 1);
          if (ban) {
            res.writeHead(403, {
              ...SECURITY_HEADERS,
              Connection: 'close',
              'Retry-After': String(ban.durationSec),
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'no-store',
            });
            res.end(renderLoginGateHtml({ error: '异常重试过多，当前 IP 已被封禁' }));
            return;
          }
          res.writeHead(401, {
            ...SECURITY_HEADERS,
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(renderLoginGateHtml({ error: '好友邀请链接已失效或过期，请让房主重新复制', room: roomParam }));
          return;
        }

        // Landing page shows clean passcode gate; APIs & assets return strict 401
        if (pathname === '/' || pathname === '/index.html') {
          res.writeHead(401, {
            ...SECURITY_HEADERS,
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(req.method === 'HEAD' ? undefined : renderLoginGateHtml({ room: roomParam }));
          return;
        }

        res.writeHead(401, {
          ...SECURITY_HEADERS,
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end('Unauthorized');
        return;
      }
    }

    // Mint 2-hour signed room-scoped friend invite token (requires authenticated session)
    if (pathname === '/api/invite') {
      const roomCode = (urlObj.searchParams.get('room') || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
      if (!roomCode) {
        sendJson(res, 400, { error: 'missing_room' }, req.method);
        return;
      }
      const minted = auth.mintInviteToken(roomCode);
      sendJson(
        res,
        200,
        minted ? { inviteToken: minted.token, expiresInSec: minted.expiresInSec } : { inviteToken: null },
        req.method
      );
      return;
    }

    if (pathname === '/api/rooms') {
      sendJson(res, 200, { rooms: roomManager.getPublicRooms() }, req.method);
      return;
    }

    await serveStaticFile(pathname, res, req.method, () => {
      auth.recordFailure(clientIp, 'path_traversal', 3);
    });
  });

  // Harden HTTP server against Slowloris & connection exhaustion
  httpServer.requestTimeout = 10_000;
  httpServer.headersTimeout = 5_000;
  httpServer.keepAliveTimeout = 15_000;
  httpServer.maxRequestsPerSocket = 200;

  const wss = new WebSocketServer(httpServer, {
    path: '/ws',
    trustProxy,
    allowedOrigins,
    maxConnections,
    isIpBanned: (ip) => auth.isBanned(ip),
    onSecurityViolation: (ip, reason, weight) => auth.recordFailure(ip, reason, weight),
    authorizeRequest: (req) => auth.verifySessionRequest(req).ok,
    ...(maxConnectionsPerIp !== undefined ? { maxConnectionsPerIp } : {}),
  });
  wss.on('connection', (ws) => {
    roomManager.registerClient(ws);
  });

  return {
    httpServer,
    wss,
    roomManager,
    auth,
    start() {
      return new Promise((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(port, host, () => {
          httpServer.off('error', reject);
          const addr = httpServer.address();
          resolve({
            host: typeof addr === 'object' && addr ? addr.address : host,
            port: typeof addr === 'object' && addr ? addr.port : port,
          });
        });
      });
    },
    stop() {
      return new Promise((resolve) => {
        wss.close();
        roomManager.dispose();
        auth.dispose();
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      });
    },
  };
}

function getLanAddresses() {
  const result = [];
  let ifaces;
  try {
    ifaces = os.networkInterfaces();
  } catch {
    return result;
  }
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal) {
        result.push(entry.address);
      }
    }
  }
  return result;
}

// Run directly if executed via `node server/index.js`
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const srv = createBilliardsServer();
  srv.start().then(({ host, port }) => {
    const displayHost = host === '0.0.0.0' ? 'localhost' : host;
    console.log(`🎱 卓球在线 (Billiards Online) 已启动！`);
    console.log(`   监听地址: http://${displayHost}:${port}`);
    if (host === '0.0.0.0' || host === '::') {
      for (const ip of getLanAddresses()) {
        console.log(`   手机/局域网访问: http://${ip}:${port}`);
      }
    }
  }).catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });

  const shutdown = () => {
    srv.stop().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
