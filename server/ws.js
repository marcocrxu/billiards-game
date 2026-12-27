/**
 * Zero-dependency RFC 6455 WebSocket server built directly on Node.js `http` & `crypto`.
 * Supports text messages, fragmented frames, >64KB frames, ping/pong heartbeats,
 * clean close handshakes, and payload size guards.
 */

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD_BYTES = 16 * 1024; // 16 KB per message cap (game payloads are <2 KB)
const MAX_BUFFER_BYTES = 64 * 1024;  // Prevent partial-frame memory exhaustion

function isLoopbackIp(ip) {
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

export function extractClientIp(req, trustProxy = false) {
  const remote = req.socket?.remoteAddress || 'unknown';
  if (trustProxy && isLoopbackIp(remote)) {
    const xReal = req.headers['x-real-ip'];
    if (typeof xReal === 'string' && xReal.trim()) {
      return xReal.trim().slice(0, 64);
    }
  }
  return remote;
}

function isOriginAllowed(req, allowedOrigins = null) {
  const origin = req.headers.origin;
  // Non-browser clients (e.g. CLI/tests) omit Origin; browsers always send Origin on WS
  if (!origin) return true;
  if (origin === 'null') return false;

  let originUrl;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }

  if (allowedOrigins && allowedOrigins.size > 0) {
    return allowedOrigins.has(originUrl.origin);
  }

  // Strict same-host enforcement prevents Cross-Site WebSocket Hijacking (CSWSH)
  const hostHeader = (req.headers.host || '').trim().toLowerCase();
  if (!hostHeader) return false;
  return originUrl.host.toLowerCase() === hostHeader;
}

const OPCODE = {
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
};

function encodeFrame(opcode, payloadBuffer = Buffer.alloc(0)) {
  const len = payloadBuffer.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuffer]);
}

export class WSConnection extends EventEmitter {
  constructor(socket, id, req, { clientIp = 'unknown', maxMsgsPerSec = 50, hardMsgsPerSec = 140 } = {}) {
    super();
    this.socket = socket;
    this.id = id;
    this.req = req;
    this.clientIp = clientIp;
    this.closed = false;
    this.isAlive = true;

    this._maxMsgsPerSec = maxMsgsPerSec;
    this._hardMsgsPerSec = hardMsgsPerSec;
    this._rateWindowStart = Date.now();
    this._rateCount = 0;

    this._buffer = Buffer.alloc(0);
    this._fragments = [];
    this._fragmentOpcode = null;
    this._fragmentBytes = 0;

    socket.setNoDelay(true);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', (err) => {
      if (!this.closed) {
        this.emit('error', err);
      }
      this.terminate();
    });
    socket.on('close', () => {
      this._finalizeClose(1006, 'socket_closed');
    });
    socket.on('end', () => {
      this.terminate();
    });
  }

  send(data) {
    if (this.closed || this.socket.destroyed) return false;
    const text = typeof data === 'string' ? data : JSON.stringify(data);
    const payload = Buffer.from(text, 'utf8');
    try {
      this.socket.write(encodeFrame(OPCODE.TEXT, payload));
      return true;
    } catch {
      return false;
    }
  }

  ping(payload = Buffer.alloc(0)) {
    if (this.closed || this.socket.destroyed) return;
    try {
      this.socket.write(encodeFrame(OPCODE.PING, payload));
    } catch {
      // ignore write error on dead socket
    }
  }

  pong(payload = Buffer.alloc(0)) {
    if (this.closed || this.socket.destroyed) return;
    try {
      this.socket.write(encodeFrame(OPCODE.PONG, payload));
    } catch {
      // ignore
    }
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 120);
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    try {
      if (!this.socket.destroyed) {
        this.socket.write(encodeFrame(OPCODE.CLOSE, payload));
        this.socket.end();
      }
    } catch {
      // ignore
    }
    this._finalizeClose(code, reason);
  }

  terminate() {
    try {
      if (!this.socket.destroyed) this.socket.destroy();
    } catch {
      // ignore
    }
    this._finalizeClose(1006, 'terminated');
  }

  _finalizeClose(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this._buffer = Buffer.alloc(0);
    this._fragments = [];
    this.emit('close', code, reason);
  }

  _onData(chunk) {
    if (this.closed) return;
    if (this._buffer.length + chunk.length > MAX_BUFFER_BYTES) {
      this.close(1009, 'buffer_limit_exceeded');
      return;
    }
    this._buffer = this._buffer.length === 0 ? chunk : Buffer.concat([this._buffer, chunk]);
    this._processBuffer();
  }

  _processBuffer() {
    while (this._buffer.length >= 2 && !this.closed) {
      const b0 = this._buffer[0];
      const b1 = this._buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this._buffer.length < 4) return;
        payloadLen = this._buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this._buffer.length < 10) return;
        const bigLen = this._buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_PAYLOAD_BYTES)) {
          this.close(1009, 'message_too_big');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_PAYLOAD_BYTES) {
        this.close(1009, 'message_too_big');
        return;
      }

      // RFC 6455: Client-to-server frames MUST be masked
      if (!masked) {
        this.close(1002, 'unmasked_client_frame');
        return;
      }

      const frameSize = offset + 4 + payloadLen;
      if (this._buffer.length < frameSize) return;

      const maskKey = this._buffer.subarray(offset, offset + 4);
      const maskedPayload = this._buffer.subarray(offset + 4, frameSize);
      const payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = maskedPayload[i] ^ maskKey[i & 3];
      }

      this._buffer = this._buffer.subarray(frameSize);
      this.isAlive = true;

      this._handleFrame(fin, opcode, payload);
    }
  }

  _handleFrame(fin, opcode, payload) {
    // Control frames (cannot be fragmented per RFC 6455)
    if (opcode === OPCODE.CLOSE) {
      let code = 1000;
      let reason = '';
      if (payload.length >= 2) {
        code = payload.readUInt16BE(0);
        reason = payload.subarray(2).toString('utf8');
      }
      this.close(code, reason);
      return;
    }
    if (opcode === OPCODE.PING) {
      this.pong(payload);
      return;
    }
    if (opcode === OPCODE.PONG) {
      this.isAlive = true;
      this.emit('pong');
      return;
    }

    // Data frames
    if (opcode === OPCODE.TEXT || opcode === OPCODE.BINARY) {
      if (this._fragmentOpcode !== null) {
        this.close(1002, 'unexpected_data_frame');
        return;
      }
      if (fin) {
        if (!this._checkMsgRate()) return;
        if (opcode === OPCODE.TEXT) {
          this.emit('message', payload.toString('utf8'));
        } else {
          this.emit('binary', payload);
        }
      } else {
        this._fragmentOpcode = opcode;
        this._fragments = [payload];
        this._fragmentBytes = payload.length;
      }
    } else if (opcode === OPCODE.CONTINUATION) {
      if (this._fragmentOpcode === null) {
        this.close(1002, 'unexpected_continuation');
        return;
      }
      this._fragmentBytes += payload.length;
      if (this._fragmentBytes > MAX_PAYLOAD_BYTES) {
        this.close(1009, 'message_too_big');
        return;
      }
      this._fragments.push(payload);
      if (fin) {
        if (!this._checkMsgRate()) return;
        const full = Buffer.concat(this._fragments);
        const op = this._fragmentOpcode;
        this._fragments = [];
        this._fragmentOpcode = null;
        this._fragmentBytes = 0;
        if (op === OPCODE.TEXT) {
          this.emit('message', full.toString('utf8'));
        } else {
          this.emit('binary', full);
        }
      }
    } else {
      this.close(1002, 'unsupported_opcode');
    }
  }

  _checkMsgRate() {
    const now = Date.now();
    if (now - this._rateWindowStart >= 1000) {
      this._rateWindowStart = now;
      this._rateCount = 0;
    }
    this._rateCount++;
    if (this._rateCount > this._hardMsgsPerSec) {
      this.close(1008, 'rate_limit_exceeded');
      return false;
    }
    return this._rateCount <= this._maxMsgsPerSec;
  }
}

export class WebSocketServer extends EventEmitter {
  constructor(
    httpServer,
    {
      path = '/ws',
      heartbeatMs = 25000,
      maxConnections = 60,
      maxConnectionsPerIp = 10,
      trustProxy = false,
      allowedOrigins = null,
      authorizeRequest = null,
      isIpBanned = null,
      onSecurityViolation = null,
    } = {}
  ) {
    super();
    this.path = path;
    this.maxConnections = maxConnections;
    this.maxConnectionsPerIp = maxConnectionsPerIp;
    this.trustProxy = trustProxy;
    this.allowedOrigins = allowedOrigins ? new Set(allowedOrigins) : null;
    this.authorizeRequest = authorizeRequest;
    this.isIpBanned = isIpBanned;
    this.onSecurityViolation = onSecurityViolation;

    this.clients = new Map();
    this._ipCounts = new Map();
    this._nextId = 1;

    this._onUpgrade = (req, socket, head) => this._handleUpgrade(req, socket, head);
    httpServer.on('upgrade', this._onUpgrade);

    this._heartbeat = setInterval(() => {
      for (const client of this.clients.values()) {
        if (!client.isAlive) {
          client.terminate();
          continue;
        }
        client.isAlive = false;
        client.ping();
      }
    }, heartbeatMs);
    this._heartbeat.unref?.();
  }

  _handleUpgrade(req, socket, head) {
    const urlPath = (req.url || '/').split('?')[0];
    if (this.path && urlPath !== this.path) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const upgrade = (req.headers.upgrade || '').toLowerCase();
    const key = req.headers['sec-websocket-key'];
    if (upgrade !== 'websocket' || !key) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const clientIp = extractClientIp(req, this.trustProxy);
    if (this.isIpBanned && this.isIpBanned(clientIp)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    if (!isOriginAllowed(req, this.allowedOrigins)) {
      this.onSecurityViolation?.(clientIp, 'bad_origin', 2);
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    if (this.authorizeRequest && !this.authorizeRequest(req)) {
      this.onSecurityViolation?.(clientIp, 'unauth_ws', 1);
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    if (this.clients.size >= this.maxConnections) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const curIpCount = this._ipCounts.get(clientIp) || 0;
    if (curIpCount >= this.maxConnectionsPerIp) {
      socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const accept = crypto
      .createHash('sha1')
      .update(key.trim() + WS_GUID)
      .digest('base64');

    const responseHeaders = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n');

    socket.write(responseHeaders);

    const id = `c_${this._nextId++}_${crypto.randomBytes(3).toString('hex')}`;
    const conn = new WSConnection(socket, id, req, { clientIp });
    this.clients.set(id, conn);
    this._ipCounts.set(clientIp, curIpCount + 1);

    conn.on('close', () => {
      this.clients.delete(id);
      const nextCount = (this._ipCounts.get(clientIp) || 1) - 1;
      if (nextCount <= 0) this._ipCounts.delete(clientIp);
      else this._ipCounts.set(clientIp, nextCount);
    });

    this.emit('connection', conn, req);

    if (head && head.length > 0) {
      conn._onData(head);
    }
  }

  close() {
    clearInterval(this._heartbeat);
    for (const client of this.clients.values()) {
      client.close(1001, 'server_shutdown');
      client.terminate();
    }
    this.clients.clear();
  }
}
