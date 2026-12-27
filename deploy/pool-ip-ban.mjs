#!/usr/bin/env node
/**
 * Lightweight kernel-level nftables IP auto-ban guard for Billiards Online.
 *
 * Watches:
 * 1. `[SECURITY][BAN] ip=<IP> durationSec=<SEC>` emitted by `billiards-web.service`
 * 2. Repeated 429 / 403 / 401 bursts targeting `/pool/` in `/var/log/nginx/access.log`
 *
 * Drops banned IPs on TCP ports 80 & 443 directly in Linux kernel netfilter (`inet pool_guard`)
 * with automatic kernel-managed timeout (`flags timeout`).
 *
 * Safety invariants:
 * - Default chain policy is `accept` (never touches SSH port 22 or unrelated traffic).
 * - Loopback, RFC1918 private ranges, link-local, and configured whitelist IPs are NEVER banned.
 * - Uses `execFile('nft', [...])` with strict `net.isIP()` validation (zero shell invocation).
 */

import { execFile, spawn } from 'node:child_process';
import net from 'node:net';

const NFT_BIN = '/usr/sbin/nft';
const JOURNALCTL_BIN = '/usr/bin/journalctl';
const TAIL_BIN = '/usr/bin/tail';
const NGINX_ACCESS_LOG = process.env.NGINX_ACCESS_LOG || '/var/log/nginx/access.log';
const WHITELIST = new Set(
  (process.env.BAN_WHITELIST || '127.0.0.1,::1,121.41.49.23')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
);

const NGINX_BURST_LIMIT = 15;       // 15 denied/rate-limited hits to /pool/ within 60s -> kernel ban
const NGINX_WINDOW_MS = 60_000;
const ESCALATION_SECS = [15 * 60, 2 * 3600, 24 * 3600]; // 15m -> 2h -> 24h

const nginxHits = new Map();   // ip -> number[]
const offenseCounts = new Map(); // ip -> { count, lastMs }

function isProtectedIp(ip) {
  if (!ip || WHITELIST.has(ip)) return true;
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts[0] === 127) return true;                           // loopback
    if (parts[0] === 10) return true;                            // RFC1918
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;       // link-local
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true; // CGNAT/Alibaba internal
    return false;
  }
  if (net.isIPv6(ip)) {
    const low = ip.toLowerCase();
    if (low === '::1' || low.startsWith('fe80:') || low.startsWith('fc') || low.startsWith('fd')) {
      return true;
    }
    return false;
  }
  return true;
}

function runNft(args) {
  return new Promise((resolve, reject) => {
    execFile(NFT_BIN, args, { timeout: 5000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr || err.message));
      else resolve(stdout);
    });
  });
}

async function ensureNftTable() {
  const ruleset = [
    'add table inet pool_guard',
    'add set inet pool_guard banned_v4 { type ipv4_addr; flags timeout; size 65536; }',
    'add set inet pool_guard banned_v6 { type ipv6_addr; flags timeout; size 65536; }',
    'add chain inet pool_guard input { type filter hook input priority 0; policy accept; }',
    'flush chain inet pool_guard input',
    'add rule inet pool_guard input tcp dport { 80, 443 } ip saddr @banned_v4 counter drop',
    'add rule inet pool_guard input tcp dport { 80, 443 } ip6 saddr @banned_v6 counter drop',
  ].join('\n');

  return new Promise((resolve, reject) => {
    const child = spawn(NFT_BIN, ['-f', '-'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let errOut = '';
    child.stderr.on('data', (d) => { errOut += d.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`nft init failed (${code}): ${errOut}`));
    });
    child.stdin.end(ruleset + '\n');
  });
}

async function kernelBanIp(rawIp, durationSec, reason) {
  const ip = String(rawIp || '').trim().replace(/^::ffff:/, '');
  const ipVer = net.isIP(ip);
  if (ipVer === 0 || isProtectedIp(ip)) return;

  const clampedSec = Math.max(60, Math.min(86400, Math.round(Number(durationSec) || 900)));
  const setName = ipVer === 4 ? 'banned_v4' : 'banned_v6';

  try {
    // Delete first if already present so timeout refreshes cleanly to new escalated TTL
    await runNft(['delete', 'element', 'inet', 'pool_guard', setName, `{ ${ip} }`]).catch(() => {});
    await runNft(['add', 'element', 'inet', 'pool_guard', setName, `{ ${ip} timeout ${clampedSec}s }`]);
    console.log(`[POOL-GUARD] Kernel-banned ${ip} for ${clampedSec}s (reason=${reason})`);
  } catch (err) {
    console.error(`[POOL-GUARD] Failed to ban ${ip}:`, err.message);
  }
}

function handleAppJournalLine(line) {
  const m = line.match(/\[SECURITY\]\[BAN\]\s+ip=(\S+)\s+durationSec=(\d+)(?:\s+offense=\d+)?(?:\s+reason=(\S+))?/);
  if (!m) return;
  const [, ip, durStr, reason = 'app_ban'] = m;
  kernelBanIp(ip, Number(durStr), reason);
}

// Standard nginx combined log: `<ip> - - [time] "METHOD /pool/... HTTP/x" <status> ...`
const NGINX_LINE_RE = /^(\S+)\s+\S+\s+\S+\s+\[[^\]]+\]\s+"[A-Z]+\s+\/pool(?:\/|\?|\s)[^"]*"\s+(401|403|429)\s+/;

function handleNginxLine(line) {
  const m = line.match(NGINX_LINE_RE);
  if (!m) return;
  const ip = m[1].replace(/^::ffff:/, '');
  const status = m[2];
  if (isProtectedIp(ip)) return;

  const now = Date.now();
  const cutoff = now - NGINX_WINDOW_MS;
  const arr = (nginxHits.get(ip) || []).filter((t) => t > cutoff);
  arr.push(now);

  if (arr.length >= NGINX_BURST_LIMIT) {
    nginxHits.delete(ip);
    const prev = offenseCounts.get(ip);
    const count = (prev && now - prev.lastMs < 48 * 3600_000 ? prev.count : 0) + 1;
    offenseCounts.set(ip, { count, lastMs: now });
    const dur = ESCALATION_SECS[Math.min(count - 1, ESCALATION_SECS.length - 1)];
    kernelBanIp(ip, dur, `nginx_${status}_burst`);
  } else {
    if (nginxHits.size > 10_000) {
      const oldest = nginxHits.keys().next().value;
      if (oldest !== undefined) nginxHits.delete(oldest);
    }
    nginxHits.set(ip, arr);
  }
}

function watchLines(bin, args, onLine, label) {
  const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) onLine(line);
    }
  });
  child.stderr.on('data', (chunk) => {
    const msg = chunk.toString('utf8').trim();
    if (msg) console.error(`[POOL-GUARD][${label}] ${msg}`);
  });
  child.on('close', (code) => {
    console.warn(`[POOL-GUARD] ${label} exited (${code}), restarting in 3s...`);
    setTimeout(() => watchLines(bin, args, onLine, label), 3000);
  });
  return child;
}

async function main() {
  await ensureNftTable();
  console.log('[POOL-GUARD] nftables table `inet pool_guard` active (TCP 80/443 drop set ready).');

  watchLines(
    JOURNALCTL_BIN,
    ['-u', 'billiards-web.service', '-f', '-n', '0', '-o', 'cat'],
    handleAppJournalLine,
    'journalctl'
  );

  watchLines(
    TAIL_BIN,
    ['-n', '0', '-F', NGINX_ACCESS_LOG],
    handleNginxLine,
    'nginx-log'
  );

  setInterval(() => {
    const cutoff = Date.now() - NGINX_WINDOW_MS;
    for (const [ip, arr] of nginxHits.entries()) {
      const kept = arr.filter((t) => t > cutoff);
      if (kept.length === 0) nginxHits.delete(ip);
      else nginxHits.set(ip, kept);
    }
  }, 60_000).unref?.();
}

main().catch((err) => {
  console.error('[POOL-GUARD] Fatal startup error:', err);
  process.exit(1);
});
