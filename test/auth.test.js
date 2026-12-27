import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';

import { createBilliardsServer } from '../server/index.js';
import { AuthGuard } from '../server/auth.js';

function rawUpgrade(port, headers = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (v) => { if (!settled) { settled = true; resolve(v); } };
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
    sock.on('error', (err) => { if (!settled) reject(err); });
  });
}

test('Access key gate blocks unauthenticated HTTP/WS, supports login cookie, signed friend invites, and brute-force lockout', async () => {
  const srv = createBilliardsServer({
    host: '127.0.0.1',
    port: 0,
    accessKey: 'TestPass-9876',
    cookiePath: '/',
    maxFailPerWindow: 3,
    banDurationsSec: [60, 120, 300],
    allowLoopbackBan: true,
  });
  const { port } = await srv.start();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Unauthenticated access to landing shows login gate (401); assets & APIs & WS rejected (401)
    const gateRes = await fetch(`${base}/`);
    assert.equal(gateRes.status, 401);
    const gateHtml = await gateRes.text();
    assert.match(gateHtml, /访问口令/);

    const jsRes = await fetch(`${base}/js/main.js`);
    assert.equal(jsRes.status, 401);

    const apiRes = await fetch(`${base}/api/rooms`);
    assert.equal(apiRes.status, 401);

    const unauthWs = await rawUpgrade(port, { Origin: `http://127.0.0.1:${port}` });
    assert.match(unauthWs, /401 Unauthorized/);

    // Health check & icons stay reachable
    const healthRes = await fetch(`${base}/api/health`);
    assert.equal(healthRes.status, 200);

    // 2. Wrong passcode returns 401; valid passcode returns 303 + HttpOnly cookie
    const badLogin = await fetch(`${base}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'key=wrong',
      redirect: 'manual',
    });
    assert.equal(badLogin.status, 401);

    const goodLogin = await fetch(`${base}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'key=TestPass-9876&room=ABC123',
      redirect: 'manual',
    });
    assert.equal(goodLogin.status, 303);
    assert.equal(goodLogin.headers.get('location'), '/?room=ABC123');
    const setCookie = goodLogin.headers.get('set-cookie') || '';
    assert.match(setCookie, /billiards_auth=owner\./);
    assert.match(setCookie, /HttpOnly/);
    const ownerCookie = setCookie.split(';')[0];

    // 3. Authenticated owner can load game, WS, and mint 2-hour signed room invite
    const authIdx = await fetch(`${base}/`, { headers: { Cookie: ownerCookie } });
    assert.equal(authIdx.status, 200);
    assert.match(await authIdx.text(), /tableCanvas/);

    const authWs = await rawUpgrade(port, {
      Origin: `http://127.0.0.1:${port}`,
      Cookie: ownerCookie,
    });
    assert.match(authWs, /101 Switching Protocols/);

    const inviteRes = await fetch(`${base}/api/invite?room=K7M9P2`, {
      headers: { Cookie: ownerCookie },
    });
    assert.equal(inviteRes.status, 200);
    const { inviteToken } = await inviteRes.json();
    assert.ok(inviteToken && inviteToken.includes('.'));

    // 4. Friend opens invite link -> gets guest cookie & 302 redirect stripping invite token!
    const friendRes = await fetch(`${base}/?room=K7M9P2&invite=${encodeURIComponent(inviteToken)}`, {
      redirect: 'manual',
    });
    assert.equal(friendRes.status, 302);
    assert.equal(friendRes.headers.get('location'), '/?room=K7M9P2');
    const friendSetCookie = friendRes.headers.get('set-cookie') || '';
    assert.match(friendSetCookie, /billiards_auth=guest\./);
    const friendCookie = friendSetCookie.split(';')[0];

    const friendWs = await rawUpgrade(port, {
      Origin: `http://127.0.0.1:${port}`,
      Cookie: friendCookie,
    });
    assert.match(friendWs, /101 Switching Protocols/);

    // 5. Tampered room code with same invite token is rejected!
    const forgedRes = await fetch(`${base}/?room=OTHER9&invite=${encodeURIComponent(inviteToken)}`, {
      redirect: 'manual',
    });
    assert.equal(forgedRes.status, 401);

    // 6. Auto-ban triggers after maxFailPerWindow (3) failed retries
    // (forgedRes above already counted as strike #1 after clearFailures on goodLogin)
    const f2 = await fetch(`${base}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'key=nope',
      redirect: 'manual',
    });
    assert.equal(f2.status, 401);

    // 3rd strike triggers immediate IP ban (403 + Retry-After)
    const f3 = await fetch(`${base}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'key=nope',
      redirect: 'manual',
    });
    assert.equal(f3.status, 403);
    assert.ok(Number(f3.headers.get('retry-after')) >= 55);

    // Once banned, even valid login, landing page, and WS upgrade are immediately dropped (403)
    const bannedLogin = await fetch(`${base}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'key=TestPass-9876',
      redirect: 'manual',
    });
    assert.equal(bannedLogin.status, 403);

    const bannedHome = await fetch(`${base}/`);
    assert.equal(bannedHome.status, 403);

    const bannedWs = await rawUpgrade(port, {
      Origin: `http://127.0.0.1:${port}`,
      Cookie: ownerCookie,
    });
    assert.match(bannedWs, /403 Forbidden/);
  } finally {
    await srv.stop();
  }
});

test('AuthGuard escalates IP ban durations (15m -> 2h -> 24h) and protects loopback by default', () => {
  const bans = [];
  const guard = new AuthGuard({
    accessKey: 'k',
    maxFailPerWindow: 2,
    onBan: (ev) => bans.push(ev),
  });
  try {
    // Loopback is never banned when allowLoopbackBan=false
    for (let i = 0; i < 10; i++) {
      assert.equal(guard.recordFailure('127.0.0.1', 'test'), null);
    }
    assert.equal(guard.isBanned('127.0.0.1'), false);

    // External IP escalates 900s -> 7200s -> 86400s across offenses
    const ip = '203.0.113.42';
    assert.equal(guard.recordFailure(ip, 'bad_passcode'), null);
    const b1 = guard.recordFailure(ip, 'bad_passcode');
    assert.equal(b1.durationSec, 900);
    assert.equal(b1.offenses, 1);
    assert.equal(guard.isBanned(ip), true);

    assert.equal(guard.recordFailure(ip, 'bad_passcode'), null);
    const b2 = guard.recordFailure(ip, 'bad_passcode');
    assert.equal(b2.durationSec, 7200);
    assert.equal(b2.offenses, 2);

    assert.equal(guard.recordFailure(ip, 'bad_passcode'), null);
    const b3 = guard.recordFailure(ip, 'bad_passcode');
    assert.equal(b3.durationSec, 86400);
    assert.equal(b3.offenses, 3);
  } finally {
    guard.dispose();
  }
});
