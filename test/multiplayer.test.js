import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';

import { createBilliardsServer } from '../server/index.js';

function connectWS(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const queue = [];
    const waiters = [];

    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (waiters.length > 0) {
        const idx = waiters.findIndex((w) => !w.predicate || w.predicate(msg));
        if (idx !== -1) {
          const w = waiters.splice(idx, 1)[0];
          clearTimeout(w.timer);
          w.resolve(msg);
          return;
        }
      }
      queue.push(msg);
    });

    ws.nextMsg = (predicate = null, timeoutMs = 4000) => {
      const idx = queue.findIndex((m) => !predicate || predicate(m));
      if (idx !== -1) {
        return Promise.resolve(queue.splice(idx, 1)[0]);
      }
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const wi = waiters.findIndex((w) => w.resolve === res);
          if (wi !== -1) waiters.splice(wi, 1);
          rej(new Error('Timed out waiting for WebSocket message'));
        }, timeoutMs);
        waiters.push({ predicate, resolve: res, reject: rej, timer });
      });
    };

    ws.sendJson = (obj) => ws.send(JSON.stringify(obj));

    ws.addEventListener('open', () => resolve(ws));
    ws.addEventListener('error', (err) => reject(err));
  });
}

test('HTTP endpoints, static assets, and path traversal guard work properly', async () => {
  const srv = createBilliardsServer({ host: '127.0.0.1', port: 0 });
  const { port } = await srv.start();
  const base = `http://127.0.0.1:${port}`;

  try {
    const health = await fetch(`${base}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal('totalRooms' in health, false, 'Public health endpoint should not leak internal room counts');

    const indexRes = await fetch(`${base}/`);
    assert.equal(indexRes.status, 200);
    assert.match(indexRes.headers.get('content-type') || '', /text\/html/);
    assert.equal(indexRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(indexRes.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(indexRes.headers.get('x-content-type-options'), 'nosniff');
    assert.match(indexRes.headers.get('content-security-policy') || '', /default-src 'self'/);

    const sharedRes = await fetch(`${base}/shared/physics.js`);
    assert.equal(sharedRes.status, 200);
    assert.match(sharedRes.headers.get('content-type') || '', /javascript/);

    const badRes = await fetch(`${base}/shared/..%2Fserver%2Findex.js`);
    assert.ok(badRes.status === 403 || badRes.status === 404);
  } finally {
    await srv.stop();
  }
});

test('Full remote multiplayer flow: room creation, join, spectator, aim sync, authoritative shot, reconnect, rematch', async () => {
  const srv = createBilliardsServer({ host: '127.0.0.1', port: 0, reconnectGraceMs: 5000 });
  const { port } = await srv.start();
  const wsUrl = `ws://127.0.0.1:${port}/ws`;

  let p1, p2, spec, p2Reconnect;
  try {
    p1 = await connectWS(wsUrl);
    const w1 = await p1.nextMsg((m) => m.type === 'welcome');
    assert.ok(w1.clientId);

    // 1. Player 1 creates 8-ball room
    p1.sendJson({ type: 'create_room', name: 'Alice', mode: '8ball', isPublic: true });
    const joined1 = await p1.nextMsg((m) => m.type === 'room_joined');
    assert.equal(joined1.seat, 0);
    assert.equal(joined1.room.status, 'waiting');
    const code = joined1.room.code;
    assert.equal(code.length, 6);

    // 2. Player 2 joins via room code -> game starts immediately
    p2 = await connectWS(wsUrl);
    await p2.nextMsg((m) => m.type === 'welcome');
    p2.sendJson({ type: 'join_room', code, name: 'Bob' });

    const [joined2, updated1] = await Promise.all([
      p2.nextMsg((m) => m.type === 'room_joined'),
      p1.nextMsg((m) => m.type === 'room_updated' && m.room.status === 'playing'),
    ]);
    assert.equal(joined2.seat, 1);
    assert.equal(joined2.room.status, 'playing');
    assert.ok(joined2.sessionToken);
    assert.equal(updated1.room.players[1].name, 'Bob');

    // 3. Player 3 joins as Spectator
    spec = await connectWS(wsUrl);
    await spec.nextMsg((m) => m.type === 'welcome');
    spec.sendJson({ type: 'join_room', code, name: 'Watcher' });
    const [joinedSpec] = await Promise.all([
      spec.nextMsg((m) => m.type === 'room_joined'),
      p1.nextMsg((m) => m.type === 'room_updated' && m.room.spectators.length === 1),
    ]);
    assert.equal(joinedSpec.seat, 'spectator');

    // 4. Out-of-turn shoot by Player 2 is rejected
    p2.sendJson({ type: 'shoot', angle: 0, power: 0.8, spinX: 0, spinY: 0 });
    const err2 = await p2.nextMsg((m) => m.type === 'error');
    assert.equal(err2.code, 'NOT_YOUR_TURN');

    // 5. Real-time aim update relays to opponent & spectator
    p1.sendJson({ type: 'aim_update', angle: 0.123, power: 0.4, spinX: 0.1, spinY: -0.2, aiming: true });
    const [aim2, aimSpec] = await Promise.all([
      p2.nextMsg((m) => m.type === 'remote_aim'),
      spec.nextMsg((m) => m.type === 'remote_aim'),
    ]);
    assert.equal(aim2.seat, 0);
    assert.equal(aim2.angle, 0.123);
    assert.equal(aimSpec.power, 0.4);

    // 6. Authoritative break shot by Player 1
    p1.sendJson({ type: 'shoot', angle: 0, power: 0.95, spinX: 0, spinY: 0.1 });
    const [start1, start2, startSpec] = await Promise.all([
      p1.nextMsg((m) => m.type === 'shot_start'),
      p2.nextMsg((m) => m.type === 'shot_start'),
      spec.nextMsg((m) => m.type === 'shot_start'),
    ]);
    assert.equal(start1.shotId, 1);
    assert.equal(start2.shotId, 1);
    assert.equal(startSpec.shooter, 0);

    // Both seated clients report animation completion -> immediate authoritative settlement
    p1.sendJson({ type: 'shot_done', shotId: 1 });
    p2.sendJson({ type: 'shot_done', shotId: 1 });

    const [settled1, settled2] = await Promise.all([
      p1.nextMsg((m) => m.type === 'shot_settled'),
      p2.nextMsg((m) => m.type === 'shot_settled'),
    ]);
    assert.equal(settled1.gameState.shotCount, 1);
    assert.equal(settled1.gameState.breakShot, false);
    assert.deepEqual(settled1.gameState.balls, settled2.gameState.balls);

    // 7. Chat & Emotes broadcast
    p1.sendJson({ type: 'chat', text: '好球！' });
    const chat2 = await p2.nextMsg((m) => m.type === 'chat_msg' && m.seat === 0);
    assert.equal(chat2.text, '好球！');

    p2.sendJson({ type: 'emote', emoteId: 'baibai' });
    const emote1 = await p1.nextMsg((m) => m.type === 'emote_event');
    assert.equal(emote1.emoteId, 'baibai');
    assert.equal(emote1.seat, 1);

    // 8. Reconnection with sessionToken restores seat 1
    const bobToken = joined2.sessionToken;
    p2.close();
    await p1.nextMsg((m) => m.type === 'room_updated' && m.room.players[1]?.connected === false);

    p2Reconnect = await connectWS(wsUrl);
    await p2Reconnect.nextMsg((m) => m.type === 'welcome');
    p2Reconnect.sendJson({ type: 'join_room', code, name: 'Bob', sessionToken: bobToken });
    const [rejoined2] = await Promise.all([
      p2Reconnect.nextMsg((m) => m.type === 'room_joined'),
      p1.nextMsg((m) => m.type === 'room_updated' && m.room.players[1]?.connected === true),
    ]);
    assert.equal(rejoined2.seat, 1);
    assert.equal(rejoined2.room.players[1].connected, true);

    // 9. Forfeit + Rematch voting swaps break player cleanly
    p1.sendJson({ type: 'forfeit' });
    const fin1 = await p1.nextMsg((m) => m.type === 'room_updated' && m.room.status === 'finished');
    assert.equal(fin1.room.gameState.winner, 1);
    assert.equal(fin1.room.players[1].score, 1);

    p1.sendJson({ type: 'rematch_request' });
    p2Reconnect.sendJson({ type: 'rematch_request' });
    const rematch1 = await p1.nextMsg((m) => m.type === 'room_updated' && m.room.status === 'playing');
    assert.equal(rematch1.room.gameState.currentTurn, 1); // Break swapped to seat 1!
    assert.equal(rematch1.room.gameState.breakShot, true);
  } finally {
    p1?.close();
    p2?.close();
    p2Reconnect?.close();
    spec?.close();
    await srv.stop();
  }
});

function rawUpgradeHandshake(port, headers = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const sock = net.connect(port, '127.0.0.1', () => {
      const lines = [
        'GET /ws HTTP/1.1',
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        '',
        '',
      ];
      sock.write(lines.join('\r\n'));
    });
    let data = '';
    sock.on('data', (chunk) => {
      data += chunk.toString('utf8');
      if (data.includes('\r\n\r\n')) {
        sock.destroy();
        finish(data.split('\r\n')[0]);
      }
    });
    sock.on('close', () => finish(data.split('\r\n')[0] || 'CLOSED'));
    sock.on('error', (err) => {
      if (!settled) reject(err);
    });
  });
}

test('Security controls: CSWSH Origin check, per-IP WS limit, private rooms, and join brute-force rate limit', async () => {
  const srv = createBilliardsServer({
    host: '127.0.0.1',
    port: 0,
    maxConnectionsPerIp: 2,
    maxJoinPerMin: 3,
  });
  const { port } = await srv.start();
  const base = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws`;

  let c1, c2;
  try {
    // 1. Cross-origin WS rejected with 403
    const evilStatus = await rawUpgradeHandshake(port, { Origin: 'https://evil.example.com' });
    assert.match(evilStatus, /403 Forbidden/);

    // 2. Same-origin WS accepted with 101
    const goodStatus = await rawUpgradeHandshake(port, { Origin: `http://127.0.0.1:${port}` });
    assert.match(goodStatus, /101 Switching Protocols/);
    // Allow server to observe the destroyed probe socket closing
    await new Promise((r) => setTimeout(r, 30));

    // 3. Per-IP concurrent WS limit enforced (limit = 2)
    c1 = await connectWS(wsUrl);
    await c1.nextMsg((m) => m.type === 'welcome');
    c2 = await connectWS(wsUrl);
    await c2.nextMsg((m) => m.type === 'welcome');
    const overLimitStatus = await rawUpgradeHandshake(port, { Origin: `http://127.0.0.1:${port}` });
    assert.match(overLimitStatus, /429 Too Many Requests/);

    // 4. Rooms default to private and do not leak in /api/rooms
    c1.sendJson({ type: 'create_room', name: 'SecretHost', mode: '8ball' });
    const created = await c1.nextMsg((m) => m.type === 'room_joined');
    assert.equal(created.room.isPublic, false);
    const roomsRes = await fetch(`${base}/api/rooms`).then((r) => r.json());
    assert.equal(roomsRes.rooms.length, 0);

    // 5. Room code brute-force attempts trigger RATE_LIMITED after maxJoinPerMin=3
    for (let i = 0; i < 3; i++) {
      c2.sendJson({ type: 'join_room', code: `BAD00${i}`, name: 'Probe' });
      const err = await c2.nextMsg((m) => m.type === 'error');
      assert.equal(err.code, 'ROOM_NOT_FOUND');
    }
    c2.sendJson({ type: 'join_room', code: 'BAD009', name: 'Probe' });
    const rl = await c2.nextMsg((m) => m.type === 'error');
    assert.equal(rl.code, 'RATE_LIMITED');
  } finally {
    c1?.close();
    c2?.close();
    await srv.stop();
  }
});
