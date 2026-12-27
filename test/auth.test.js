import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';

import { createBilliardsServer } from '../server/index.js';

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

    // 6. Brute-force lockout after maxFailPerWindow (3) failed guesses
    // (forgedRes above already counted as failure #1 after clearFailures on goodLogin)
    for (let i = 0; i < 2; i++) {
      const f = await fetch(`${base}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'key=nope',
        redirect: 'manual',
      });
      assert.equal(f.status, 401);
    }
    const locked = await fetch(`${base}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'key=TestPass-9876', // Even correct key is locked out!
      redirect: 'manual',
    });
    assert.equal(locked.status, 429);
  } finally {
    await srv.stop();
  }
});
