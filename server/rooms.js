/**
 * Authoritative multiplayer room manager.
 * Handles room creation, invite codes, player seats, spectator mode,
 * reconnection grace periods, real-time aim sync, authoritative physics simulation,
 * chat, emotes, and rematch voting.
 */

import crypto from 'node:crypto';
import { GAME_MODES } from '../shared/constants.js';
import {
  cloneBalls,
  isValidCuePlacement,
  sanitizeShotParams,
  serializeBalls,
  simulateShot,
} from '../shared/physics.js';
import {
  createGameState,
  evaluateShot,
  serializeGameState,
} from '../shared/rules.js';

const ROOM_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const ALLOWED_EMOTES = new Set(['nice', 'fire', 'oops', 'think', 'target', 'gg', 'baibai']);
const RECONNECT_GRACE_MS = 60_000;
const EMPTY_ROOM_TTL_MS = 60_000;
const MAX_ROOMS = 100;
const MAX_SPECTATORS_PER_ROOM = 16;
const DANGEROUS_CHARS_RE = /[\u0000-\u001F\u007F\u200E\u200F\u202A-\u202E\u2066-\u2069]+/g;

function generateRoomCode(existing) {
  for (let tries = 0; tries < 50; tries++) {
    let code = '';
    const bytes = crypto.randomBytes(6);
    for (let i = 0; i < 6; i++) {
      code += ROOM_ALPHABET[bytes[i] % ROOM_ALPHABET.length];
    }
    if (!existing.has(code)) return code;
  }
  return crypto.randomBytes(4).toString('hex').toUpperCase();
}

function sanitizeName(raw) {
  const s = String(raw || '')
    .replace(DANGEROUS_CHARS_RE, ' ')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 18);
  return s || `球手${Math.floor(100 + Math.random() * 900)}`;
}

function sanitizeChat(raw) {
  return String(raw || '')
    .replace(DANGEROUS_CHARS_RE, ' ')
    .trim()
    .slice(0, 200);
}

export class RoomManager {
  constructor({
    reconnectGraceMs = RECONNECT_GRACE_MS,
    maxRooms = MAX_ROOMS,
    maxCreatePerMin = 8,
    maxJoinPerMin = 20,
    onAbuse = null,
  } = {}) {
    this.rooms = new Map();       // code -> room
    this.clientRoom = new Map();  // clientId -> { code, seat, name }
    this.clients = new Map();     // clientId -> WSConnection
    this.reconnectGraceMs = reconnectGraceMs;
    this.maxRooms = maxRooms;
    this.maxCreatePerMin = maxCreatePerMin;
    this.maxJoinPerMin = maxJoinPerMin;
    this.onAbuse = onAbuse;

    this._ipActionHits = new Map(); // `${ip}:${action}` -> number[] timestamps
    this._clientCooldowns = new Map(); // clientId -> { chatAt, emoteAt }

    this._cleanupInterval = setInterval(() => this._cleanupStaleRooms(), 30_000);
    this._cleanupInterval.unref?.();
  }

  _consumeIpQuota(ip, action, limit, windowMs = 60_000) {
    const key = `${ip || 'unknown'}:${action}`;
    const now = Date.now();
    const cutoff = now - windowMs;
    const arr = (this._ipActionHits.get(key) || []).filter((t) => t > cutoff);
    if (arr.length >= limit) {
      this._ipActionHits.set(key, arr);
      return false;
    }
    arr.push(now);
    this._ipActionHits.set(key, arr);
    return true;
  }

  dispose() {
    clearInterval(this._cleanupInterval);
    for (const room of this.rooms.values()) {
      this._clearRoomTimers(room);
    }
    this.rooms.clear();
    this.clientRoom.clear();
    this.clients.clear();
  }

  _clearRoomTimers(room) {
    if (room.simTimer) {
      clearTimeout(room.simTimer);
      room.simTimer = null;
    }
    for (const p of room.players) {
      if (p && p.disconnectTimer) {
        clearTimeout(p.disconnectTimer);
        p.disconnectTimer = null;
      }
    }
  }

  registerClient(ws) {
    this.clients.set(ws.id, ws);
    ws.send({ type: 'welcome', clientId: ws.id });

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        ws.send({ type: 'error', code: 'BAD_JSON', message: '无效的消息格式' });
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;
      this.handleMessage(ws, msg);
    });

    ws.on('close', () => {
      this.handleDisconnect(ws.id);
      this.clients.delete(ws.id);
      this._clientCooldowns.delete(ws.id);
    });
  }

  handleMessage(ws, msg) {
    switch (msg.type) {
      case 'ping':
        ws.send({ type: 'pong', t: msg.t, serverTime: Date.now() });
        break;
      case 'list_rooms':
        ws.send({ type: 'room_list', rooms: this.getPublicRooms() });
        break;
      case 'create_room':
        this.createRoom(ws, msg);
        break;
      case 'join_room':
        this.joinRoom(ws, msg);
        break;
      case 'leave_room':
        this.leaveRoom(ws.id, true);
        break;
      case 'aim_update':
        this.handleAimUpdate(ws, msg);
        break;
      case 'place_cue_preview':
        this.handlePlaceCuePreview(ws, msg);
        break;
      case 'place_cue':
        this.handlePlaceCue(ws, msg);
        break;
      case 'shoot':
        this.handleShoot(ws, msg);
        break;
      case 'shot_done':
        this.handleShotDone(ws, msg);
        break;
      case 'chat':
        this.handleChat(ws, msg);
        break;
      case 'emote':
        this.handleEmote(ws, msg);
        break;
      case 'rematch_request':
        this.handleRematch(ws);
        break;
      case 'forfeit':
        this.handleForfeit(ws);
        break;
      default:
        ws.send({ type: 'error', code: 'UNKNOWN_TYPE', message: `未知指令: ${msg.type}` });
    }
  }

  getStats() {
    let playing = 0;
    let waiting = 0;
    for (const room of this.rooms.values()) {
      if (room.status === 'playing') playing++;
      else if (room.status === 'waiting') waiting++;
    }
    return {
      onlineClients: this.clients.size,
      totalRooms: this.rooms.size,
      playingRooms: playing,
      waitingRooms: waiting,
    };
  }

  getPublicRooms() {
    const list = [];
    for (const room of this.rooms.values()) {
      if (!room.isPublic) continue;
      const seated = room.players.filter(Boolean).length;
      if (seated === 0) continue;
      list.push({
        code: room.code,
        mode: room.mode,
        status: room.status,
        players: room.players.map((p) => (p ? { name: p.name, connected: p.connected } : null)),
        spectatorCount: room.spectators.size,
        createdAt: room.createdAt,
      });
    }
    list.sort((a, b) => {
      // Waiting rooms first, then newest
      if (a.status === 'waiting' && b.status !== 'waiting') return -1;
      if (a.status !== 'waiting' && b.status === 'waiting') return 1;
      return b.createdAt - a.createdAt;
    });
    return list.slice(0, 20);
  }

  serializeRoom(room) {
    return {
      code: room.code,
      mode: room.mode,
      isPublic: room.isPublic,
      status: room.status,
      simulating: room.simulating,
      players: room.players.map((p, idx) =>
        p
          ? {
              seat: idx,
              name: p.name,
              connected: p.connected,
              score: p.score,
              rematchReady: p.rematchReady,
            }
          : null
      ),
      spectators: Array.from(room.spectators.values()).map((s) => ({ name: s.name })),
      gameState: serializeGameState(room.gameState),
      chatHistory: room.chatHistory.slice(-30),
    };
  }

  _broadcast(room, payload, excludeClientId = null) {
    for (const p of room.players) {
      if (!p || !p.connected || p.clientId === excludeClientId) continue;
      const sock = this.clients.get(p.clientId);
      if (sock) sock.send(payload);
    }
    for (const spec of room.spectators.values()) {
      if (spec.clientId === excludeClientId) continue;
      const sock = this.clients.get(spec.clientId);
      if (sock) sock.send(payload);
    }
  }

  createRoom(ws, msg) {
    if (!this._consumeIpQuota(ws.clientIp, 'create', this.maxCreatePerMin)) {
      this.onAbuse?.(ws.clientIp, 'create_room_flood', 2);
      ws.send({ type: 'error', code: 'RATE_LIMITED', message: '创建房间过于频繁，请稍后再试' });
      return;
    }
    if (this.rooms.size >= this.maxRooms) {
      ws.send({ type: 'error', code: 'SERVER_FULL', message: '当前房间数量已达上限，请稍后再试' });
      return;
    }

    this.leaveRoom(ws.id, true);

    const mode = msg.mode === GAME_MODES.NINE_BALL ? GAME_MODES.NINE_BALL : GAME_MODES.EIGHT_BALL;
    // Security default: rooms are private unless explicitly opted into public listing
    const isPublic = msg.isPublic === true;
    const name = sanitizeName(msg.name);
    const code = generateRoomCode(this.rooms);
    const sessionToken = crypto.randomBytes(12).toString('hex');

    const room = {
      code,
      mode,
      isPublic,
      status: 'waiting',
      starter: 0,
      simulating: false,
      simTimer: null,
      pendingShot: null,
      shotSeq: 0,
      players: [
        {
          clientId: ws.id,
          sessionToken,
          name,
          connected: true,
          disconnectTimer: null,
          rematchReady: false,
          score: 0,
        },
        null,
      ],
      spectators: new Map(),
      gameState: createGameState(mode, 0),
      chatHistory: [],
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
    };

    this.rooms.set(code, room);
    this.clientRoom.set(ws.id, { code, seat: 0, name });

    ws.send({
      type: 'room_joined',
      room: this.serializeRoom(room),
      seat: 0,
      sessionToken,
    });
  }

  joinRoom(ws, msg) {
    if (!this._consumeIpQuota(ws.clientIp, 'join', this.maxJoinPerMin)) {
      this.onAbuse?.(ws.clientIp, 'join_room_bruteforce', 2);
      ws.send({ type: 'error', code: 'RATE_LIMITED', message: '加入尝试过于频繁，请稍后再试' });
      return;
    }
    const code = String(msg.code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
    const room = this.rooms.get(code);
    if (!room) {
      ws.send({ type: 'error', code: 'ROOM_NOT_FOUND', message: `房间 ${code || '?'} 不存在或已关闭` });
      return;
    }

    this.leaveRoom(ws.id, true);

    const name = sanitizeName(msg.name);
    const token = typeof msg.sessionToken === 'string' ? msg.sessionToken : null;
    room.lastActivityAt = Date.now();

    // 1. Check session token reconnection first
    if (token) {
      for (let i = 0; i < 2; i++) {
        const p = room.players[i];
        if (p && p.sessionToken === token) {
          if (p.disconnectTimer) {
            clearTimeout(p.disconnectTimer);
            p.disconnectTimer = null;
          }
          // Kick stale previous socket if still open
          if (p.clientId && p.clientId !== ws.id) {
            this.clientRoom.delete(p.clientId);
          }
          p.clientId = ws.id;
          p.connected = true;
          if (msg.name) p.name = name;
          this.clientRoom.set(ws.id, { code, seat: i, name: p.name });

          ws.send({
            type: 'room_joined',
            room: this.serializeRoom(room),
            seat: i,
            sessionToken: p.sessionToken,
          });
          this._pushSystemChat(room, `${p.name} 已重新连接`);
          this._broadcast(room, { type: 'room_updated', room: this.serializeRoom(room) });
          return;
        }
      }
    }

    // 2. Claim an open player seat if available
    const openSeat = room.players[0] === null ? 0 : room.players[1] === null ? 1 : -1;
    if (openSeat !== -1) {
      const sessionToken = crypto.randomBytes(12).toString('hex');
      room.players[openSeat] = {
        clientId: ws.id,
        sessionToken,
        name,
        connected: true,
        disconnectTimer: null,
        rematchReady: false,
        score: 0,
      };
      this.clientRoom.set(ws.id, { code, seat: openSeat, name });

      // Start match when both seats are filled
      if (room.players[0] && room.players[1] && room.status === 'waiting') {
        room.status = 'playing';
        room.gameState = createGameState(room.mode, room.starter);
        this._pushSystemChat(room, `${name} 加入对战，比赛开始！`);
      } else {
        this._pushSystemChat(room, `${name} 加入了房间`);
      }

      ws.send({
        type: 'room_joined',
        room: this.serializeRoom(room),
        seat: openSeat,
        sessionToken,
      });
      this._broadcast(room, { type: 'room_updated', room: this.serializeRoom(room) }, ws.id);
      return;
    }

    // 3. Otherwise join as Spectator (bounded to prevent room flooding)
    if (room.spectators.size >= MAX_SPECTATORS_PER_ROOM) {
      ws.send({ type: 'error', code: 'ROOM_FULL', message: '该房间观战人数已满' });
      return;
    }
    room.spectators.set(ws.id, { clientId: ws.id, name });
    this.clientRoom.set(ws.id, { code, seat: 'spectator', name });

    ws.send({
      type: 'room_joined',
      room: this.serializeRoom(room),
      seat: 'spectator',
      sessionToken: null,
    });
    this._pushSystemChat(room, `${name} 进入房间观战`);
    this._broadcast(room, { type: 'room_updated', room: this.serializeRoom(room) }, ws.id);
  }

  handleDisconnect(clientId) {
    this.leaveRoom(clientId, false);
  }

  leaveRoom(clientId, voluntary = true) {
    const info = this.clientRoom.get(clientId);
    if (!info) return;
    this.clientRoom.delete(clientId);

    const room = this.rooms.get(info.code);
    if (!room) return;
    room.lastActivityAt = Date.now();

    if (info.seat === 'spectator') {
      room.spectators.delete(clientId);
      this._broadcast(room, { type: 'room_updated', room: this.serializeRoom(room) });
      return;
    }

    const seat = info.seat;
    const player = room.players[seat];
    if (!player || player.clientId !== clientId) return;

    if (voluntary) {
      if (player.disconnectTimer) clearTimeout(player.disconnectTimer);
      const leavingName = player.name;
      room.players[seat] = null;

      // If opponent was mid-match, reset to waiting so another friend can join
      if (room.status === 'playing' && room.gameState.phase === 'playing') {
        const otherSeat = seat === 0 ? 1 : 0;
        if (room.players[otherSeat]) {
          this._clearSim(room);
          room.status = 'waiting';
          room.gameState = createGameState(room.mode, otherSeat);
          room.players[otherSeat].rematchReady = false;
        }
      }

      this._pushSystemChat(room, `${leavingName} 离开了房间`);

      // Delete room immediately if no players remain
      if (!room.players[0] && !room.players[1]) {
        this._broadcast(room, { type: 'error', code: 'ROOM_CLOSED', message: '所有球手已离开，房间关闭' });
        this._clearRoomTimers(room);
        this.rooms.delete(room.code);
        return;
      }

      this._broadcast(room, { type: 'room_updated', room: this.serializeRoom(room) });
    } else {
      // Unexpected disconnect: hold seat during reconnect grace window
      player.connected = false;
      this._pushSystemChat(room, `${player.name} 连接断开，等待重连（60秒）...`);
      this._broadcast(room, { type: 'room_updated', room: this.serializeRoom(room) });

      player.disconnectTimer = setTimeout(() => {
        player.disconnectTimer = null;
        if (room.players[seat] !== player || player.connected) return;

        room.players[seat] = null;
        this._pushSystemChat(room, `${player.name} 重连超时，已移出座位`);

        if (!room.players[0] && !room.players[1]) {
          this._clearRoomTimers(room);
          this.rooms.delete(room.code);
          return;
        }

        if (room.status === 'playing') {
          this._clearSim(room);
          room.status = 'waiting';
          const remaining = room.players[0] ? 0 : 1;
          room.gameState = createGameState(room.mode, remaining);
        }
        this._broadcast(room, { type: 'room_updated', room: this.serializeRoom(room) });
      }, this.reconnectGraceMs);
      player.disconnectTimer.unref?.();
    }
  }

  _getAuthorizedRoom(ws, requireTurn = false) {
    const info = this.clientRoom.get(ws.id);
    if (!info) return null;
    const room = this.rooms.get(info.code);
    if (!room) return null;
    if (requireTurn) {
      if (info.seat !== 0 && info.seat !== 1) return null;
      if (room.status !== 'playing' || room.gameState.phase !== 'playing') return null;
      if (room.simulating) return null;
      if (room.gameState.currentTurn !== info.seat) return null;
    }
    return { room, info };
  }

  handleAimUpdate(ws, msg) {
    const ctx = this._getAuthorizedRoom(ws, true);
    if (!ctx) return;
    const { room, info } = ctx;
    room.lastActivityAt = Date.now();

    this._broadcast(
      room,
      {
        type: 'remote_aim',
        seat: info.seat,
        angle: Number.isFinite(msg.angle) ? msg.angle : 0,
        power: Number.isFinite(msg.power) ? Math.max(0, Math.min(1, msg.power)) : 0,
        spinX: Number.isFinite(msg.spinX) ? Math.max(-0.85, Math.min(0.85, msg.spinX)) : 0,
        spinY: Number.isFinite(msg.spinY) ? Math.max(-0.85, Math.min(0.85, msg.spinY)) : 0,
        aiming: !!msg.aiming,
      },
      ws.id
    );
  }

  handlePlaceCuePreview(ws, msg) {
    const ctx = this._getAuthorizedRoom(ws, true);
    if (!ctx) return;
    const { room, info } = ctx;
    if (!room.gameState.ballInHand) return;
    if (!Number.isFinite(msg.x) || !Number.isFinite(msg.y)) return;

    this._broadcast(
      room,
      {
        type: 'remote_cue_move',
        seat: info.seat,
        x: msg.x,
        y: msg.y,
      },
      ws.id
    );
  }

  handlePlaceCue(ws, msg) {
    const ctx = this._getAuthorizedRoom(ws, true);
    if (!ctx) return;
    const { room, info } = ctx;
    if (!room.gameState.ballInHand) {
      ws.send({ type: 'error', code: 'NOT_BALL_IN_HAND', message: '当前不能放置自由球' });
      return;
    }
    if (!isValidCuePlacement(room.gameState.balls, msg.x, msg.y, room.gameState.kitchenOnly)) {
      ws.send({ type: 'error', code: 'INVALID_PLACEMENT', message: '白球位置无效，请避开其他球和库边' });
      return;
    }

    const cue = room.gameState.balls.find((b) => b.id === 0);
    if (cue) {
      cue.pocketed = false;
      cue.x = Math.round(msg.x * 1000) / 1000;
      cue.y = Math.round(msg.y * 1000) / 1000;
      cue.vx = cue.vy = cue.rvx = cue.rvy = cue.sz = 0;
    }
    room.lastActivityAt = Date.now();

    this._broadcast(room, {
      type: 'cue_placed',
      seat: info.seat,
      x: cue.x,
      y: cue.y,
      gameState: serializeGameState(room.gameState),
    });
  }

  handleShoot(ws, msg) {
    const ctx = this._getAuthorizedRoom(ws, true);
    if (!ctx) {
      ws.send({ type: 'error', code: 'NOT_YOUR_TURN', message: '当前不是你的击球回合' });
      return;
    }
    const { room, info } = ctx;
    room.lastActivityAt = Date.now();

    // Optional atomic cue ball placement right before striking on ball-in-hand
    if (room.gameState.ballInHand && Number.isFinite(msg.cueX) && Number.isFinite(msg.cueY)) {
      if (isValidCuePlacement(room.gameState.balls, msg.cueX, msg.cueY, room.gameState.kitchenOnly)) {
        const cue = room.gameState.balls.find((b) => b.id === 0);
        if (cue) {
          cue.pocketed = false;
          cue.x = Math.round(msg.cueX * 1000) / 1000;
          cue.y = Math.round(msg.cueY * 1000) / 1000;
        }
      }
    }

    const sanitizedParams = sanitizeShotParams(msg);
    // Start simulation from exact serialized coordinates so server & clients share identical floats!
    const startSerialized = serializeBalls(room.gameState.balls);
    const startBalls = startSerialized.map((b) => ({
      id: b.id,
      x: b.x,
      y: b.y,
      vx: 0,
      vy: 0,
      rvx: 0,
      rvy: 0,
      sz: 0,
      pocketed: b.pocketed,
    }));

    const simResult = simulateShot(startBalls, sanitizedParams, true);
    const nextState = evaluateShot(room.gameState, simResult.balls, simResult.events);
    const durationMs = Math.round(simResult.durationSec * 1000);
    const shotId = ++room.shotSeq;

    room.simulating = true;
    room.pendingShot = {
      shotId,
      shooter: info.seat,
      nextState,
      ackedBy: new Set(),
      durationMs,
    };

    // Broadcast shot_start so every client runs the identical deterministic animation at 60/120fps
    this._broadcast(room, {
      type: 'shot_start',
      shotId,
      shooter: info.seat,
      startBalls: startSerialized,
      params: sanitizedParams,
      durationMs,
    });

    // Server authoritative settlement timer (prevents backgrounded tabs from stalling match)
    const settleDelay = Math.max(350, Math.min(durationMs + 750, 20_000));
    room.simTimer = setTimeout(() => {
      this._settlePendingShot(room, shotId);
    }, settleDelay);
    room.simTimer.unref?.();
  }

  handleShotDone(ws, msg) {
    const info = this.clientRoom.get(ws.id);
    if (!info || (info.seat !== 0 && info.seat !== 1)) return;
    const room = this.rooms.get(info.code);
    if (!room || !room.simulating || !room.pendingShot) return;
    if (msg.shotId !== room.pendingShot.shotId) return;

    room.pendingShot.ackedBy.add(info.seat);

    // Once all currently connected seated players finish animating, settle immediately!
    const requiredSeats = [];
    for (let i = 0; i < 2; i++) {
      if (room.players[i] && room.players[i].connected) requiredSeats.push(i);
    }
    if (requiredSeats.every((s) => room.pendingShot.ackedBy.has(s))) {
      this._settlePendingShot(room, msg.shotId);
    }
  }

  _clearSim(room) {
    if (room.simTimer) {
      clearTimeout(room.simTimer);
      room.simTimer = null;
    }
    room.simulating = false;
    room.pendingShot = null;
  }

  _settlePendingShot(room, shotId) {
    if (!room.pendingShot || room.pendingShot.shotId !== shotId) return;
    const { nextState } = room.pendingShot;
    this._clearSim(room);

    room.gameState = nextState;

    if (nextState.phase === 'finished') {
      room.status = 'finished';
      if (nextState.winner === 0 || nextState.winner === 1) {
        const winPlayer = room.players[nextState.winner];
        if (winPlayer) {
          winPlayer.score += 1;
          this._pushSystemChat(room, `🏆 ${winPlayer.name} 赢得本局！`);
        }
      }
      for (const p of room.players) {
        if (p) p.rematchReady = false;
      }
    }

    this._broadcast(room, {
      type: 'shot_settled',
      shotId,
      gameState: serializeGameState(room.gameState),
      room: this.serializeRoom(room),
    });
  }

  handleChat(ws, msg) {
    const ctx = this._getAuthorizedRoom(ws, false);
    if (!ctx) return;
    const now = Date.now();
    const cd = this._clientCooldowns.get(ws.id) || { chatAt: 0, emoteAt: 0 };
    if (now - cd.chatAt < 650) return;
    cd.chatAt = now;
    this._clientCooldowns.set(ws.id, cd);

    const { room, info } = ctx;
    const text = sanitizeChat(msg.text);
    if (!text) return;

    room.lastActivityAt = now;
    const entry = {
      id: `${now}_${Math.random().toString(36).slice(2, 6)}`,
      seat: info.seat,
      name: info.name,
      text,
      ts: now,
    };
    room.chatHistory.push(entry);
    if (room.chatHistory.length > 50) room.chatHistory.shift();

    this._broadcast(room, { type: 'chat_msg', ...entry });
  }

  handleEmote(ws, msg) {
    const ctx = this._getAuthorizedRoom(ws, false);
    if (!ctx) return;
    const now = Date.now();
    const cd = this._clientCooldowns.get(ws.id) || { chatAt: 0, emoteAt: 0 };
    if (now - cd.emoteAt < 1100) return;
    cd.emoteAt = now;
    this._clientCooldowns.set(ws.id, cd);

    const { room, info } = ctx;
    const emoteId = String(msg.emoteId || '');
    if (!ALLOWED_EMOTES.has(emoteId)) return;

    room.lastActivityAt = now;
    this._broadcast(room, {
      type: 'emote_event',
      seat: info.seat,
      name: info.name,
      emoteId,
      ts: now,
    });
  }

  handleRematch(ws) {
    const ctx = this._getAuthorizedRoom(ws, false);
    if (!ctx) return;
    const { room, info } = ctx;
    if (info.seat !== 0 && info.seat !== 1) return;
    if (room.status !== 'finished') return;
    const player = room.players[info.seat];
    if (!player) return;

    player.rematchReady = true;
    room.lastActivityAt = Date.now();

    if (room.players[0]?.rematchReady && room.players[1]?.rematchReady) {
      room.starter = room.starter === 0 ? 1 : 0;
      room.status = 'playing';
      room.players[0].rematchReady = false;
      room.players[1].rematchReady = false;
      room.gameState = createGameState(room.mode, room.starter);
      this._pushSystemChat(room, `新的一局开始！本局由 ${room.players[room.starter].name} 开球`);
    } else {
      this._pushSystemChat(room, `${player.name} 想要再来一局`);
    }

    this._broadcast(room, { type: 'room_updated', room: this.serializeRoom(room) });
  }

  handleForfeit(ws) {
    const ctx = this._getAuthorizedRoom(ws, false);
    if (!ctx) return;
    const { room, info } = ctx;
    if (info.seat !== 0 && info.seat !== 1) return;
    if (room.status !== 'playing') return;

    this._clearSim(room);
    const opponent = info.seat === 0 ? 1 : 0;
    room.status = 'finished';
    room.gameState.phase = 'finished';
    room.gameState.winner = opponent;
    room.gameState.winReason = 'forfeit';
    if (room.players[opponent]) {
      room.players[opponent].score += 1;
    }
    this._pushSystemChat(room, `${info.name} 认输，${room.players[opponent]?.name || '对手'} 获胜`);
    this._broadcast(room, { type: 'room_updated', room: this.serializeRoom(room) });
  }

  _pushSystemChat(room, text) {
    const entry = {
      id: `sys_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      seat: 'system',
      name: '系统',
      text,
      ts: Date.now(),
    };
    room.chatHistory.push(entry);
    if (room.chatHistory.length > 50) room.chatHistory.shift();
    this._broadcast(room, { type: 'chat_msg', ...entry });
  }

  _cleanupStaleRooms() {
    const now = Date.now();
    for (const [code, room] of this.rooms.entries()) {
      const hasConnected =
        room.players.some((p) => p && p.connected) || room.spectators.size > 0;
      const idleMs = now - room.lastActivityAt;
      if ((!hasConnected && idleMs > EMPTY_ROOM_TTL_MS) || idleMs > 2 * 3600_000) {
        this._clearRoomTimers(room);
        this.rooms.delete(code);
      }
    }
    // Prune expired IP rate-limit records
    const cutoff = now - 60_000;
    for (const [key, arr] of this._ipActionHits.entries()) {
      const kept = arr.filter((t) => t > cutoff);
      if (kept.length === 0) this._ipActionHits.delete(key);
      else this._ipActionHits.set(key, kept);
    }
  }
}
