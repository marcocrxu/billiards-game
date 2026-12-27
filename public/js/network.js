/**
 * Resilient WebSocket multiplayer client with auto-reconnect, RTT latency measurement,
 * session-token recovery, and throttled aim/placement streaming.
 */

export class NetworkClient {
  constructor(handlers = {}) {
    this.handlers = handlers;
    this.ws = null;
    this.connected = false;
    this.clientId = null;
    this.rttMs = null;

    this.activeRoomCode = null;
    this.sessionToken = null;
    this.playerName = '';

    this._reconnectDelay = 1000;
    this._reconnectTimer = null;
    this._pingTimer = null;
    this._lastAimSentAt = 0;
    this._lastCueMoveSentAt = 0;
    this._manualClose = false;
  }

  connect() {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    this._manualClose = false;

    const wsUrl = new URL('./ws', window.location.href);
    wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:';
    wsUrl.search = '';
    wsUrl.hash = '';
    const url = wsUrl.href;

    this.handlers.onStatusChange?.('connecting');

    let ws;
    try {
      ws = new WebSocket(url);
    } catch {
      this._scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.addEventListener('open', () => {
      this.connected = true;
      this._reconnectDelay = 1000;
      this.handlers.onStatusChange?.('online');
      this._startPingLoop();

      // Request live public rooms list
      this.send({ type: 'list_rooms' });

      // Automatically reclaim room seat if recovering from network drop
      if (this.activeRoomCode) {
        this.send({
          type: 'join_room',
          code: this.activeRoomCode,
          name: this.playerName,
          sessionToken: this.sessionToken,
        });
      }
    });

    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;

      if (msg.type === 'welcome') {
        this.clientId = msg.clientId;
        return;
      }
      if (msg.type === 'pong') {
        if (typeof msg.t === 'number') {
          this.rttMs = Math.max(1, Math.round(performance.now() - msg.t));
          this.handlers.onPingUpdate?.(this.rttMs);
        }
        return;
      }
      if (msg.type === 'room_joined') {
        this.activeRoomCode = msg.room.code;
        this.sessionToken = msg.sessionToken;
        if (msg.sessionToken) {
          try {
            sessionStorage.setItem(`billiards_token_${msg.room.code}`, msg.sessionToken);
          } catch {
            // ignore private-mode storage errors
          }
        }
      }
      this.handlers.onMessage?.(msg);
    });

    ws.addEventListener('close', () => {
      this.connected = false;
      this._stopPingLoop();
      this.handlers.onStatusChange?.('offline');
      if (!this._manualClose) {
        this._scheduleReconnect();
      }
    });

    ws.addEventListener('error', () => {
      // close event handles reconnect cleanly
    });
  }

  _startPingLoop() {
    this._stopPingLoop();
    const sendPing = () => {
      if (this.connected) {
        this.send({ type: 'ping', t: performance.now() });
      }
    };
    sendPing();
    this._pingTimer = setInterval(sendPing, 5000);
  }

  _stopPingLoop() {
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
  }

  _scheduleReconnect() {
    if (this._reconnectTimer) return;
    const delay = this._reconnectDelay;
    this._reconnectDelay = Math.min(8000, Math.round(this._reconnectDelay * 1.6));
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this.connect();
    }, delay);
  }

  send(payload) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  createRoom(name, mode, isPublic = true) {
    this.playerName = name;
    return this.send({ type: 'create_room', name, mode, isPublic });
  }

  joinRoom(code, name) {
    const cleanCode = String(code || '').trim().toUpperCase();
    this.playerName = name;
    let savedToken = null;
    try {
      savedToken = sessionStorage.getItem(`billiards_token_${cleanCode}`);
    } catch {
      // ignore
    }
    return this.send({
      type: 'join_room',
      code: cleanCode,
      name,
      sessionToken: savedToken,
    });
  }

  leaveRoom() {
    this.activeRoomCode = null;
    this.sessionToken = null;
    return this.send({ type: 'leave_room' });
  }

  listRooms() {
    return this.send({ type: 'list_rooms' });
  }

  sendAimUpdate(aim) {
    const now = performance.now();
    if (now - this._lastAimSentAt < 40) return;
    this._lastAimSentAt = now;
    this.send({
      type: 'aim_update',
      angle: aim.angle,
      power: aim.power,
      spinX: aim.spinX,
      spinY: aim.spinY,
      aiming: aim.aiming,
    });
  }

  sendCuePreview(x, y) {
    const now = performance.now();
    if (now - this._lastCueMoveSentAt < 40) return;
    this._lastCueMoveSentAt = now;
    this.send({ type: 'place_cue_preview', x, y });
  }

  sendPlaceCue(x, y) {
    return this.send({ type: 'place_cue', x, y });
  }

  sendShoot(params) {
    return this.send({ type: 'shoot', ...params });
  }

  sendShotDone(shotId) {
    return this.send({ type: 'shot_done', shotId });
  }

  sendChat(text) {
    return this.send({ type: 'chat', text });
  }

  sendEmote(emoteId) {
    return this.send({ type: 'emote', emoteId });
  }

  sendRematch() {
    return this.send({ type: 'rematch_request' });
  }

  sendForfeit() {
    return this.send({ type: 'forfeit' });
  }
}
