/**
 * HTTP static file server + REST status API + WebSocket multiplayer server.
 * Zero external dependencies — starts instantaneously with Node.js >= 18.
 */

import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from './ws.js';
import { RoomManager } from './rooms.js';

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

async function serveStaticFile(reqPath, res, method = 'GET') {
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

export function createBilliardsServer({
  host = process.env.HOST || '127.0.0.1',
  port = Number(process.env.PORT ?? 3800),
  trustProxy = process.env.TRUST_PROXY === '1',
  allowedOrigins = process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean)
    : null,
  reconnectGraceMs,
  maxConnectionsPerIp,
  maxJoinPerMin,
} = {}) {
  const roomManager = new RoomManager({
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

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/health') {
      sendJson(res, 200, { ok: true }, req.method);
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/rooms') {
      sendJson(res, 200, { rooms: roomManager.getPublicRooms() }, req.method);
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { ...SECURITY_HEADERS, Allow: 'GET, HEAD' });
      res.end('Method Not Allowed');
      return;
    }

    await serveStaticFile(pathname, res, req.method);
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
    ...(maxConnectionsPerIp !== undefined ? { maxConnectionsPerIp } : {}),
  });
  wss.on('connection', (ws) => {
    roomManager.registerClient(ws);
  });

  return {
    httpServer,
    wss,
    roomManager,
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
