/**
 * Main client application controller for Billiards Online.
 * Unifies Online Multiplayer, vs AI, Local 2P, and Free Practice modes
 * with fixed-dt 240Hz physics animation, responsive desktop & mobile touch controls,
 * live chat/emotes, and desktop/mobile PWA installability.
 */

import { BALL_DEFS, GAME_MODES, PHYSICS, POCKETS, TABLE } from '../shared/constants.js';
import {
  applyShot,
  areBallsMoving,
  cloneBalls,
  createRack,
  findNearestValidSpot,
  hydrateBalls,
  isValidCuePlacement,
  stepPhysics,
} from '../shared/physics.js';
import {
  createGameState,
  evaluateShot,
  getLegalTargetIds,
} from '../shared/rules.js';
import { chooseAiShot, AI_DIFFICULTIES } from '../shared/ai.js';

import { SoundEngine } from './audio.js';
import { TableRenderer, FELT_THEMES } from './renderer.js';
import { TableRenderer3D } from './renderer3d.js';
import { InputController } from './input.js';
import { NetworkClient } from './network.js';

const EMOTE_TEXT = {
  baibai: '拜三拜！',
  nice: '👏 好球！',
  fire: '🔥 漂亮！',
  target: '🎯 稳了',
  think: '🤔 想想怎么打...',
  oops: '😅 手滑了',
  gg: '👍 GG!',
};

const EMOTE_IMAGES = {
  baibai: { src: './emotes/baibai.svg', alt: '拜三拜', animClass: 'emote-bai-anim' },
};

const WIN_REASON_TEXT = {
  eight_ball_win: '精准打进黑 8 球赢得本局！',
  early_eight: '黑 8 球提前落袋，判负！',
  eight_ball_foul: '击打黑 8 球时犯规，判负！',
  nine_on_break: '开球直接打进 9 号球，黄金开球大满贯！',
  nine_ball_win: '打进 9 号球赢得本局！',
  forfeit: '对手已认输',
};

const THEME_ORDER = ['emerald', 'blue', 'burgundy'];

// --- Clipboard helper with HTTP mobile browser fallback ---
async function copyTextSafe(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall through to legacy fallback
    }
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.left = '-9999px';
  ta.style.top = '0';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  ta.setSelectionRange(0, text.length);
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  document.body.removeChild(ta);
  return ok;
}

function lerpAngle(current, target, t) {
  let diff = target - current;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;
  return current + diff * t;
}

// --- DOM References ---
const $ = (id) => document.getElementById(id);

const els = {
  canvas: $('tableCanvas'),
  playerCard0: $('playerCard0'),
  playerCard1: $('playerCard1'),
  avatar0: $('avatar0'),
  avatar1: $('avatar1'),
  name0: $('name0'),
  name1: $('name1'),
  groupTag0: $('groupTag0'),
  groupTag1: $('groupTag1'),
  score0: $('score0'),
  score1: $('score1'),
  ballsMini0: $('ballsMini0'),
  ballsMini1: $('ballsMini1'),
  emoteBubble0: $('emoteBubble0'),
  emoteBubble1: $('emoteBubble1'),

  modeBadge: $('modeBadge'),
  roomCodeBtn: $('roomCodeBtn'),
  roomCodeText: $('roomCodeText'),
  pingBadge: $('pingBadge'),
  turnBanner: $('turnBanner'),

  installAppBtn: $('installAppBtn'),
  viewModeBtn: $('viewModeBtn'),
  fullscreenBtn: $('fullscreenBtn'),
  themeBtn: $('themeBtn'),
  guideBtn: $('guideBtn'),
  muteBtn: $('muteBtn'),
  chatToggleBtn: $('chatToggleBtn'),
  chatUnreadDot: $('chatUnreadDot'),
  menuBtn: $('menuBtn'),
  mobileMoreBtn: $('mobileMoreBtn'),
  mobileMoreMenu: $('mobileMoreMenu'),
  mInstallBtn: $('mInstallBtn'),
  mViewModeBtn: $('mViewModeBtn'),
  mOverviewBtn: $('mOverviewBtn'),
  mFullscreenBtn: $('mFullscreenBtn'),
  view3dFloat: $('view3dFloat'),
  overview3dBtn: $('overview3dBtn'),
  quick2dBtn: $('quick2dBtn'),
  viewSelector: $('viewSelector'),
  mThemeBtn: $('mThemeBtn'),
  mGuideBtn: $('mGuideBtn'),
  mMuteBtn: $('mMuteBtn'),
  mLockBtn: $('mLockBtn'),
  mRepositionBtn: $('mRepositionBtn'),
  mPracticeResetBtn: $('mPracticeResetBtn'),
  mPracticeBihBtn: $('mPracticeBihBtn'),
  mForfeitBtn: $('mForfeitBtn'),
  mMenuBtn: $('mMenuBtn'),
  landscapeSpinSlot: $('landscapeSpinSlot'),
  spinSection: $('spinSection'),

  toastBanner: $('toastBanner'),
  waitingCard: $('waitingCard'),
  waitingCode: $('waitingCode'),
  waitingCopyLinkBtn: $('waitingCopyLinkBtn'),
  waitingCopyCodeBtn: $('waitingCopyCodeBtn'),

  chatDrawer: $('chatDrawer'),
  chatCloseBtn: $('chatCloseBtn'),
  chatMessages: $('chatMessages'),
  chatForm: $('chatForm'),
  chatInput: $('chatInput'),
  spectatorCount: $('spectatorCount'),
  emoteBar: $('emoteBar'),

  spinPad: $('spinPad'),
  spinDot: $('spinDot'),
  spinReadout: $('spinReadout'),
  spinResetBtn: $('spinResetBtn'),
  powerTrack: $('powerTrack'),
  powerFill: $('powerFill'),
  powerCueHandle: $('powerCueHandle'),
  powerKnob: $('powerKnob'),
  powerPct: $('powerPct'),
  powerBoostBtn: $('powerBoostBtn'),
  nudgeLeftBtn: $('nudgeLeftBtn'),
  nudgeRightBtn: $('nudgeRightBtn'),
  aimWheelTrack: $('aimWheelTrack'),
  aimWheelDrum: $('aimWheelDrum'),
  wheelSensBtn: $('wheelSensBtn'),
  aimLockBtn: $('aimLockBtn'),
  repositionBtn: $('repositionBtn'),
  practiceResetBtn: $('practiceResetBtn'),
  practiceBihBtn: $('practiceBihBtn'),
  forfeitBtn: $('forfeitBtn'),

  lobbyModal: $('lobbyModal'),
  lobbyCloseBtn: $('lobbyCloseBtn'),
  inviteBanner: $('inviteBanner'),
  inviteRoomCode: $('inviteRoomCode'),
  inviteJoinNowBtn: $('inviteJoinNowBtn'),
  nicknameInput: $('nicknameInput'),
  modeSelector: $('modeSelector'),
  wsConnDot: $('wsConnDot'),
  wsConnText: $('wsConnText'),
  createRoomBtn: $('createRoomBtn'),
  publicRoomCheck: $('publicRoomCheck'),
  joinCodeInput: $('joinCodeInput'),
  joinRoomBtn: $('joinRoomBtn'),
  refreshRoomsBtn: $('refreshRoomsBtn'),
  publicRoomsList: $('publicRoomsList'),
  aiDiffSelector: $('aiDiffSelector'),
  startAiBtn: $('startAiBtn'),
  startLocalBtn: $('startLocalBtn'),
  startPracticeBtn: $('startPracticeBtn'),

  resultModal: $('resultModal'),
  resultTrophy: $('resultTrophy'),
  resultTitle: $('resultTitle'),
  resultReason: $('resultReason'),
  resultScoreLine: $('resultScoreLine'),
  rematchBtn: $('rematchBtn'),
  resultMenuBtn: $('resultMenuBtn'),
  iosFsModal: $('iosFsModal'),
  iosFsCloseBtn: $('iosFsCloseBtn'),
  iosFsOkBtn: $('iosFsOkBtn'),
};

// --- Application State ---
const audio = new SoundEngine();
const renderer = new TableRenderer(els.canvas);
const renderer3d = new TableRenderer3D(els.canvas, renderer);

const POWER_GEARS = [
  { key: 'normal', label: '标准', boost: 1.0, cls: '' },
  { key: 'strong', label: '强力', boost: 1.2, cls: 'strong' },
  { key: 'max',    label: '超强', boost: 1.4, cls: 'max' },
];

const appState = {
  playType: 'demo', // 'demo' | 'online' | 'ai' | 'local' | 'practice'
  selectedRuleMode: GAME_MODES.EIGHT_BALL,
  selectedAiDiff: 'medium',
  viewMode: localStorage.getItem('billiards_view_mode') === '3d' ? '3d' : '2d',
  showAimGuide: localStorage.getItem('billiards_guide') !== '0',
  powerGearIndex: Math.max(0, POWER_GEARS.findIndex((g) => g.key === localStorage.getItem('billiards_power_gear'))),

  // Active game state
  gameState: createGameState(GAME_MODES.EIGHT_BALL, 0),
  activeBalls: createRack(GAME_MODES.EIGHT_BALL),
  scores: [0, 0],
  playerNames: ['球手 1', '球手 2'],

  // Online room metadata
  room: null,
  mySeat: 0, // 0, 1, or 'spectator'
  pendingInviteCode: null,

  // Turn / Simulation flags
  simulating: false,
  activeShotId: null,
  simAccum: 0,
  simElapsed: 0,
  simEvents: [],
  waitingServerSettle: false,
  isPlacingBall: false,

  // Remote opponent or AI animated cue
  remoteAim: {
    visible: false,
    angle: 0,
    targetAngle: 0,
    power: 0,
    targetPower: 0,
  },
  aiTimers: [],
  unreadChat: 0,
  toastTimer: null,
  emoteTimers: [null, null],
  deferredInstallPrompt: null,
};

// --- Helper Queries ---
function getNickname() {
  const val = els.nicknameInput.value.trim();
  if (val) {
    localStorage.setItem('billiards_nick', val);
    return val;
  }
  const fallback = `球手${Math.floor(100 + Math.random() * 900)}`;
  els.nicknameInput.value = fallback;
  localStorage.setItem('billiards_nick', fallback);
  return fallback;
}

function canLocalPlayerControl() {
  if (appState.playType === 'demo') return false;
  if (appState.simulating || appState.waitingServerSettle) return false;
  if (appState.gameState.phase !== 'playing') return false;

  if (appState.playType === 'online') {
    if (!appState.room || appState.room.status !== 'playing') return false;
    if (appState.mySeat !== 0 && appState.mySeat !== 1) return false;
    return appState.gameState.currentTurn === appState.mySeat;
  }
  if (appState.playType === 'ai') {
    return appState.gameState.currentTurn === 0;
  }
  return true; // 'local' or 'practice'
}

function showToast(text, kind = 'info', durationMs = 2400) {
  els.toastBanner.textContent = text;
  els.toastBanner.className = `toast-banner ${kind}`;
  if (appState.toastTimer) clearTimeout(appState.toastTimer);
  appState.toastTimer = setTimeout(() => {
    els.toastBanner.classList.add('hidden');
  }, durationMs);
}

function showEmoteBubble(seat, emoteId) {
  if (seat !== 0 && seat !== 1) return;
  const el = seat === 0 ? els.emoteBubble0 : els.emoteBubble1;
  el.textContent = '';

  const imgSpec = EMOTE_IMAGES[emoteId];
  if (imgSpec) {
    const img = document.createElement('img');
    img.src = imgSpec.src;
    img.alt = imgSpec.alt;
    img.className = `emote-bubble-img ${imgSpec.animClass || ''}`.trim();
    el.appendChild(img);
  }
  const label = document.createElement('span');
  label.textContent = EMOTE_TEXT[emoteId] || '👏';
  el.appendChild(label);

  el.classList.remove('hidden');
  if (appState.emoteTimers[seat]) clearTimeout(appState.emoteTimers[seat]);
  appState.emoteTimers[seat] = setTimeout(() => {
    el.classList.add('hidden');
  }, 2800);
}

function clearAiTimers() {
  for (const t of appState.aiTimers) clearTimeout(t);
  appState.aiTimers = [];
}

function updateUrlRoomParam(code) {
  const url = new URL(window.location.href);
  if (code) url.searchParams.set('room', code);
  else url.searchParams.delete('room');
  window.history.replaceState({}, '', url.toString());
}

function getInviteUrl(inviteToken = null) {
  if (!appState.room) return window.location.href;
  const url = new URL(window.location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('room', appState.room.code);
  if (inviteToken) url.searchParams.set('invite', inviteToken);
  return url.toString();
}

// --- Input Controller ---
const input = new InputController(els.canvas, renderer, {
  getContext: () => ({
    balls: appState.activeBalls,
    gameState: appState.gameState,
    canControl: canLocalPlayerControl(),
    simulating: appState.simulating || appState.waitingServerSettle,
    isPlacingBall: appState.isPlacingBall,
    is3D: appState.viewMode === '3d',
    activeRenderer: appState.viewMode === '3d' ? renderer3d : renderer,
  }),
  onUserInteract: () => audio.unlock(),
  on3DPitchDelta: (deltaRad) => {
    if (renderer3d.overviewMode) {
      renderer3d.setOverview(false);
      sync3DOverviewUI();
    }
    renderer3d.adjustPitch(deltaRad);
  },
  onToggle3DOverview: () => {
    toggle3DOverview();
  },
  onAimChange: (aim) => {
    updateSpinUI(aim.spinX, aim.spinY);
    if (appState.playType === 'online' && canLocalPlayerControl()) {
      network.sendAimUpdate(aim);
    }
  },
  onPowerChange: (power) => {
    updatePowerUI(power);
  },
  onLockChange: (locked) => {
    els.aimLockBtn.textContent = locked ? '🔒 已锁定瞄准' : '🔓 锁定瞄准';
    els.aimLockBtn.classList.toggle('btn-accent', locked);
    els.aimLockBtn.classList.toggle('btn-secondary', !locked);
    els.mLockBtn.textContent = locked ? '🔒 已锁定瞄准' : '🔓 锁定瞄准';
  },
  onCuePreviewMove: (x, y) => {
    if (appState.playType === 'online' && canLocalPlayerControl()) {
      network.sendCuePreview(x, y);
    }
  },
  onPlaceCue: (x, y) => {
    handleLocalPlaceCue(x, y);
  },
  onPickupCue: () => {
    appState.isPlacingBall = true;
    showToast('拖动/点击桌面重新摆放白球', 'info', 1600);
    updateControlsVisibility();
  },
  onInvalidPlacement: () => {
    audio.playFoul();
    showToast('此处不可放置白球，请避开其他球或界外', 'foul', 1500);
  },
});

// --- Network Client ---
const network = new NetworkClient({
  onStatusChange: (status) => {
    els.wsConnDot.className = `conn-dot ${status}`;
    if (status === 'online') {
      els.wsConnText.textContent = '联机服务器已连接（支持电脑/手机跨设备对战）';
    } else if (status === 'connecting') {
      els.wsConnText.textContent = '正在连接联机服务器...';
    } else {
      els.wsConnText.textContent = '联机连接已断开，正在自动重连...';
    }
  },
  onPingUpdate: (ms) => {
    if (appState.playType === 'online') {
      els.pingBadge.textContent = `${ms} ms`;
      els.pingBadge.classList.remove('hidden');
    }
  },
  onMessage: (msg) => handleServerMessage(msg),
});

// --- Game Actions ---
function handleLocalPlaceCue(x, y) {
  if (!isValidCuePlacement(appState.activeBalls, x, y, appState.gameState.kitchenOnly)) {
    showToast('白球位置无效', 'foul', 1400);
    return;
  }

  const cue = appState.activeBalls.find((b) => b.id === 0);
  if (cue) {
    cue.pocketed = false;
    cue.x = x;
    cue.y = y;
    cue.vx = cue.vy = cue.rvx = cue.rvy = cue.sz = 0;
  }
  const stateCue = appState.gameState.balls.find((b) => b.id === 0);
  if (stateCue) {
    stateCue.pocketed = false;
    stateCue.x = x;
    stateCue.y = y;
  }

  appState.isPlacingBall = false;
  autoAimAtNearestTarget();

  if (appState.playType === 'online') {
    network.sendPlaceCue(x, y);
  }
  updateHUD();
}

function handleLocalShoot(params) {
  if (!canLocalPlayerControl()) return;
  audio.unlock();

  if (appState.playType === 'online') {
    const cue = appState.activeBalls.find((b) => b.id === 0);
    const payload = {
      ...params,
      ...(appState.gameState.ballInHand && cue ? { cueX: cue.x, cueY: cue.y } : {}),
    };
    appState.waitingServerSettle = true;
    network.sendShoot(payload);
    input.resetSpin();
    updateSpinUI(0, 0);
    updateControlsVisibility();
    return;
  }

  // Local / AI / Practice immediate shot execution
  input.resetSpin();
  updateSpinUI(0, 0);
  startShotAnimation(appState.gameState.balls, params, null);
}

function startShotAnimation(initialBalls, params, shotId) {
  const balls = hydrateBalls(initialBalls);
  const cue = balls.find((b) => b.id === 0);

  appState.activeBalls = balls;
  appState.simulating = true;
  appState.activeShotId = shotId;
  appState.simAccum = 0;
  appState.simElapsed = 0;
  appState.simEvents = [];
  appState.isPlacingBall = false;
  appState.remoteAim.visible = false;

  if (cue && !cue.pocketed) {
    renderer.spawnChalkPuff(cue.x, cue.y, params.angle);
  }
  renderer3d.notifyStrike(cue, params);
  renderer3d.setOverview(false);
  sync3DOverviewUI();
  renderer.triggerStrikeAnim();
  audio.playCueHit(params.power);

  applyShot(appState.activeBalls, params);
  updateControlsVisibility();
}

function finishLocalSimulation() {
  appState.simulating = false;

  if (appState.playType === 'online') {
    appState.waitingServerSettle = true;
    if (appState.activeShotId !== null) {
      network.sendShotDone(appState.activeShotId);
    }
    return;
  }

  // Local / AI / Practice evaluation
  const prevTurn = appState.gameState.currentTurn;
  const nextState = evaluateShot(appState.gameState, appState.activeBalls, appState.simEvents);
  appState.gameState = nextState;
  appState.activeBalls = cloneBalls(nextState.balls);

  presentShotSummary(nextState, prevTurn);

  if (nextState.phase === 'finished') {
    if (nextState.winner === 0 || nextState.winner === 1) {
      appState.scores[nextState.winner] += 1;
    }
    audio.playWin();
    updateHUD();
    showResultModal();
    return;
  }

  // Prepare next turn
  appState.isPlacingBall = nextState.ballInHand && canLocalPlayerControl();
  if (appState.isPlacingBall) {
    const cue = appState.activeBalls.find((b) => b.id === 0);
    input.cuePreviewPos = cue ? { x: cue.x, y: cue.y } : { x: TABLE.HEAD_STRING_X, y: TABLE.CENTER_Y };
  } else {
    autoAimAtNearestTarget();
  }

  updateHUD();

  // Trigger AI turn if vs AI
  if (appState.playType === 'ai' && nextState.currentTurn === 1) {
    scheduleAiTurn();
  }
}

function presentShotSummary(state, prevTurn) {
  const sum = state.lastSummary;
  if (!sum) return;

  if (sum.foul) {
    audio.playFoul();
    showToast(`犯规：${sum.foulMessage || '对手获得自由球'}`, 'foul', 2800);
  } else if (sum.groupAssigned) {
    const grpName = sum.groupAssigned.group === 'solids' ? '全色球 (1-7)' : '花色球 (9-15)';
    const who = appState.playerNames[sum.groupAssigned.player] || '球手';
    showToast(`${who} 确定目标为 ${grpName}！`, 'good', 2600);
  } else if (sum.pocketedIds && sum.pocketedIds.length > 0 && sum.continueTurn) {
    const who = appState.playerNames[sum.shooter] || '球手';
    showToast(`${who} 漂亮进球！继续击球`, 'good', 1800);
  } else if (state.currentTurn !== prevTurn && canLocalPlayerControl()) {
    audio.playTurnDing();
    showToast('轮到你击球！', 'info', 1600);
  }
}

function autoAimAtNearestTarget() {
  const cue = appState.activeBalls.find((b) => b.id === 0);
  if (!cue || cue.pocketed) return;
  const legal = getLegalTargetIds(appState.gameState, appState.gameState.currentTurn);
  let nearest = null;
  let bestD = Infinity;
  for (const b of appState.activeBalls) {
    if (b.pocketed || b.id === 0) continue;
    if (legal.length > 0 && !legal.includes(b.id)) continue;
    const d = Math.hypot(b.x - cue.x, b.y - cue.y);
    if (d < bestD) {
      bestD = d;
      nearest = b;
    }
  }
  if (nearest) {
    input.setAngle(Math.atan2(nearest.y - cue.y, nearest.x - cue.x));
  }
}

// --- AI Turn Choreography ---
function scheduleAiTurn() {
  clearAiTimers();
  if (appState.playType !== 'ai' || appState.gameState.phase !== 'playing') return;
  if (appState.gameState.currentTurn !== 1) return;

  const t1 = setTimeout(() => {
    const decision = chooseAiShot(appState.gameState, appState.selectedAiDiff);

    if (decision.cuePlacement) {
      const cue = appState.gameState.balls.find((b) => b.id === 0);
      const actCue = appState.activeBalls.find((b) => b.id === 0);
      if (cue) {
        cue.pocketed = false;
        cue.x = decision.cuePlacement.x;
        cue.y = decision.cuePlacement.y;
      }
      if (actCue) {
        actCue.pocketed = false;
        actCue.x = decision.cuePlacement.x;
        actCue.y = decision.cuePlacement.y;
      }
    }

    // Animate AI cue stick aiming and pulling back smoothly
    appState.remoteAim.visible = true;
    appState.remoteAim.angle = decision.angle + (Math.random() - 0.5) * 0.6;
    appState.remoteAim.targetAngle = decision.angle;
    appState.remoteAim.power = 0;
    appState.remoteAim.targetPower = decision.power;

    const t2 = setTimeout(() => {
      if (appState.playType !== 'ai' || appState.gameState.phase !== 'playing') return;
      startShotAnimation(appState.gameState.balls, decision, null);
    }, 900);
    appState.aiTimers.push(t2);
  }, 550);

  appState.aiTimers.push(t1);
}

// --- Server Message Handler (Online Multiplayer) ---
function handleServerMessage(msg) {
  switch (msg.type) {
    case 'room_list':
      renderPublicRooms(msg.rooms || []);
      break;

    case 'room_joined': {
      clearAiTimers();
      appState.playType = 'online';
      appState.room = msg.room;
      appState.mySeat = msg.seat;
      appState.waitingServerSettle = false;
      appState.simulating = false;
      appState.unreadChat = 0;
      els.chatUnreadDot.classList.add('hidden');

      applyAuthoritativeRoom(msg.room, true);
      updateUrlRoomParam(msg.room.code);
      els.lobbyModal.classList.add('hidden');
      els.resultModal.classList.add('hidden');
      els.inviteBanner.classList.add('hidden');

      renderChatHistory(msg.room.chatHistory || []);
      if (msg.seat === 'spectator') {
        showToast(`已进入房间 ${msg.room.code} 观战`, 'info', 2400);
      } else if (msg.room.status === 'waiting') {
        showToast(`房间 ${msg.room.code} 已创建，快分享链接邀请好友！`, 'good', 2800);
      } else {
        audio.playTurnDing();
        showToast(`已加入房间 ${msg.room.code}，对战开始！`, 'good', 2400);
      }
      break;
    }

    case 'room_updated': {
      if (appState.playType !== 'online') return;
      const prevStatus = appState.room?.status;
      appState.room = msg.room;
      applyAuthoritativeRoom(msg.room, prevStatus !== msg.room.status);
      if (prevStatus === 'waiting' && msg.room.status === 'playing') {
        audio.playTurnDing();
        showToast('好友已加入，比赛正式开始！', 'good', 2600);
      }
      if (prevStatus === 'finished' && msg.room.status === 'playing') {
        els.resultModal.classList.add('hidden');
        renderer.resetBallRotations();
        audio.playTurnDing();
        showToast('新一局比赛开始！', 'good', 2000);
      }
      if (msg.room.status === 'finished') {
        showResultModal();
      }
      break;
    }

    case 'remote_aim': {
      if (appState.playType !== 'online' || appState.simulating) return;
      if (msg.seat === appState.mySeat) return;
      appState.remoteAim.visible = true;
      appState.remoteAim.targetAngle = msg.angle;
      appState.remoteAim.targetPower = msg.power || 0;
      break;
    }

    case 'remote_cue_move': {
      if (appState.playType !== 'online' || appState.simulating) return;
      if (msg.seat === appState.mySeat) return;
      const cue = appState.activeBalls.find((b) => b.id === 0);
      if (cue) {
        cue.pocketed = false;
        cue.x = msg.x;
        cue.y = msg.y;
      }
      break;
    }

    case 'cue_placed': {
      if (appState.playType !== 'online') return;
      appState.gameState = {
        ...msg.gameState,
        balls: hydrateBalls(msg.gameState.balls),
      };
      appState.activeBalls = cloneBalls(appState.gameState.balls);
      if (msg.seat === appState.mySeat) {
        appState.isPlacingBall = false;
      }
      updateHUD();
      break;
    }

    case 'shot_start': {
      if (appState.playType !== 'online') return;
      appState.waitingServerSettle = false;
      startShotAnimation(msg.startBalls, msg.params, msg.shotId);
      break;
    }

    case 'shot_settled': {
      if (appState.playType !== 'online') return;
      const prevTurn = appState.gameState.currentTurn;
      appState.simulating = false;
      appState.waitingServerSettle = false;
      appState.activeShotId = null;
      appState.room = msg.room;
      applyAuthoritativeRoom(msg.room, false);
      presentShotSummary(appState.gameState, prevTurn);
      if (appState.gameState.phase === 'finished') {
        audio.playWin();
        showResultModal();
      }
      break;
    }

    case 'chat_msg': {
      if (appState.playType !== 'online') return;
      appendChatMessage(msg);
      if (els.chatDrawer.classList.contains('hidden') && msg.seat !== 'system') {
        appState.unreadChat++;
        els.chatUnreadDot.classList.remove('hidden');
        audio.playChatPing();
      }
      break;
    }

    case 'emote_event': {
      if (appState.playType !== 'online') return;
      showEmoteBubble(msg.seat, msg.emoteId);
      audio.playChatPing();
      break;
    }

    case 'error': {
      appState.waitingServerSettle = false;
      showToast(msg.message || '操作失败', 'foul', 2600);
      if (msg.code === 'ROOM_NOT_FOUND' || msg.code === 'ROOM_CLOSED') {
        appState.room = null;
        updateUrlRoomParam(null);
        openLobby();
      }
      break;
    }
  }
}

function applyAuthoritativeRoom(room, resetVisuals) {
  appState.gameState = {
    ...room.gameState,
    balls: hydrateBalls(room.gameState.balls),
  };
  appState.activeBalls = cloneBalls(appState.gameState.balls);
  appState.scores = [
    room.players[0]?.score || 0,
    room.players[1]?.score || 0,
  ];
  appState.playerNames = [
    room.players[0]?.name || '等待球手 1',
    room.players[1]?.name || '等待好友加入...',
  ];

  if (resetVisuals) {
    renderer.resetBallRotations();
    renderer.dropAnims = [];
    renderer.particles = [];
  }

  appState.remoteAim.visible = false;
  const myTurn = canLocalPlayerControl();
  appState.isPlacingBall = myTurn && appState.gameState.ballInHand;
  if (appState.isPlacingBall) {
    const cue = appState.activeBalls.find((b) => b.id === 0);
    input.cuePreviewPos = cue ? { x: cue.x, y: cue.y } : { x: TABLE.HEAD_STRING_X, y: TABLE.CENTER_Y };
  } else if (myTurn) {
    autoAimAtNearestTarget();
  }

  updateHUD();
}

// --- Offline Mode Starters ---
function startOfflineGame(playType, ruleMode = appState.selectedRuleMode) {
  clearAiTimers();
  if (appState.playType === 'online') {
    network.leaveRoom();
    updateUrlRoomParam(null);
  }
  appState.playType = playType;
  appState.room = null;
  appState.mySeat = 0;
  appState.simulating = false;
  appState.waitingServerSettle = false;
  appState.remoteAim.visible = false;
  appState.scores = [0, 0];

  const myNick = getNickname();
  if (playType === 'ai') {
    const diffLabel = AI_DIFFICULTIES[appState.selectedAiDiff]?.label || '标准';
    appState.playerNames = [myNick, `AI (${diffLabel})`];
  } else if (playType === 'local') {
    appState.playerNames = [myNick, '球手 2'];
  } else {
    appState.playerNames = [myNick, '自由练习'];
  }

  const mode = playType === 'practice' ? GAME_MODES.PRACTICE : ruleMode;
  appState.gameState = createGameState(mode, 0);
  appState.activeBalls = cloneBalls(appState.gameState.balls);
  renderer.resetBallRotations();
  renderer.dropAnims = [];
  renderer.particles = [];

  appState.isPlacingBall = appState.gameState.ballInHand && playType !== 'practice';
  if (appState.isPlacingBall) {
    input.cuePreviewPos = { x: TABLE.HEAD_STRING_X, y: TABLE.CENTER_Y };
  } else {
    autoAimAtNearestTarget();
  }

  els.lobbyModal.classList.add('hidden');
  els.resultModal.classList.add('hidden');
  els.chatDrawer.classList.add('hidden');
  els.waitingCard.classList.add('hidden');

  audio.unlock();
  audio.playTurnDing();
  updateHUD();
}

// --- HUD & UI Rendering ---
function updateHUD() {
  const gs = appState.gameState;
  const isOnline = appState.playType === 'online' && !!appState.room;
  const isPractice = appState.playType === 'practice';

  // Mode badge
  if (gs.mode === GAME_MODES.NINE_BALL) els.modeBadge.textContent = '美式 9 球';
  else if (gs.mode === GAME_MODES.PRACTICE) els.modeBadge.textContent = '自由练习';
  else els.modeBadge.textContent = '经典 8 球';

  // Room pill & waiting card
  els.roomCodeBtn.classList.toggle('hidden', !isOnline);
  els.chatToggleBtn.classList.toggle('hidden', !isOnline);
  els.pingBadge.classList.toggle('hidden', !isOnline || network.rttMs === null);

  if (isOnline) {
    els.roomCodeText.textContent = appState.room.code;
    els.waitingCode.textContent = appState.room.code;
    els.spectatorCount.textContent = String(appState.room.spectators?.length || 0);
    els.waitingCard.classList.toggle('hidden', appState.room.status !== 'waiting');
  } else {
    els.waitingCard.classList.add('hidden');
  }

  // Player cards
  els.name0.textContent = appState.playerNames[0];
  els.name1.textContent = appState.playerNames[1];
  els.avatar0.textContent = (appState.playerNames[0] || 'P1').slice(0, 2).toUpperCase();
  els.avatar1.textContent = (appState.playerNames[1] || 'P2').slice(0, 2).toUpperCase();
  els.score0.textContent = String(appState.scores[0]);
  els.score1.textContent = isPractice ? '-' : String(appState.scores[1]);

  const activeTurn = gs.phase === 'playing' && (!isOnline || appState.room.status === 'playing') ? gs.currentTurn : -1;
  els.playerCard0.classList.toggle('active-turn', activeTurn === 0);
  els.playerCard1.classList.toggle('active-turn', !isPractice && activeTurn === 1);
  els.playerCard0.classList.toggle('disconnected', isOnline && appState.room.players[0] && !appState.room.players[0].connected);
  els.playerCard1.classList.toggle('disconnected', isOnline && appState.room.players[1] && !appState.room.players[1].connected);

  // Group tags & remaining mini balls
  renderPlayerBalls(0, els.groupTag0, els.ballsMini0);
  renderPlayerBalls(1, els.groupTag1, els.ballsMini1);

  // Turn banner message
  if (appState.playType === 'demo') {
    els.turnBanner.textContent = '选择模式开始对局';
  } else if (isOnline && appState.room.status === 'waiting') {
    els.turnBanner.textContent = '等待好友通过邀请链接加入...';
  } else if (gs.phase === 'finished') {
    const winName = appState.playerNames[gs.winner] || '球手';
    els.turnBanner.textContent = `🏆 ${winName} 获胜！`;
  } else if (isPractice) {
    els.turnBanner.textContent = appState.isPlacingBall ? '点击球桌放置白球' : '自由练习：随时测试走位与加塞';
  } else {
    const turnName = appState.playerNames[gs.currentTurn];
    const isMine = canLocalPlayerControl() || (appState.playType === 'online' && appState.mySeat === gs.currentTurn);
    let prefix = isMine ? '轮到你' : `轮到 ${turnName}`;
    if (appState.playType === 'local') prefix = `轮到 ${turnName}`;
    if (appState.playType === 'online' && appState.mySeat === 'spectator') prefix = `观战中 · ${turnName} 击球`;

    if (gs.breakShot) {
      els.turnBanner.textContent = `${prefix} · 开球回合`;
    } else if (gs.ballInHand) {
      els.turnBanner.textContent = `${prefix} · 自由球 (可任摆白球)`;
    } else if (gs.mode === GAME_MODES.NINE_BALL) {
      const legal = getLegalTargetIds(gs, gs.currentTurn);
      els.turnBanner.textContent = `${prefix} · 需先击中 ${legal[0] ?? 9} 号球`;
    } else if (gs.tableOpen) {
      els.turnBanner.textContent = `${prefix} · 开放局面 (自由选色)`;
    } else {
      const legal = getLegalTargetIds(gs, gs.currentTurn);
      els.turnBanner.textContent = legal.length === 1 && legal[0] === 8
        ? `${prefix} · 决胜黑 8 球！`
        : `${prefix} · 击球中`;
    }
  }

  updateControlsVisibility();
}

function renderPlayerBalls(seat, tagEl, containerEl) {
  const gs = appState.gameState;
  containerEl.innerHTML = '';

  if (appState.playType === 'practice') {
    tagEl.className = 'group-tag';
    tagEl.textContent = seat === 0 ? '自由练习' : '训练台';
    return;
  }

  if (gs.mode === GAME_MODES.NINE_BALL) {
    const legal = getLegalTargetIds(gs, gs.currentTurn);
    tagEl.className = 'group-tag solids';
    tagEl.textContent = seat === gs.currentTurn ? `目标 ${legal[0] ?? 9} 号` : '9 球模式';
    if (seat === 0) {
      for (let id = 1; id <= 9; id++) {
        const b = gs.balls.find((x) => x.id === id);
        containerEl.appendChild(createMiniBallEl(id, !b || b.pocketed));
      }
    }
    return;
  }

  // 8-Ball
  const group = gs.groups[seat];
  if (!group) {
    tagEl.className = 'group-tag';
    tagEl.textContent = '未定花色';
    return;
  }

  const ids = group === 'solids' ? [1, 2, 3, 4, 5, 6, 7] : [9, 10, 11, 12, 13, 14, 15];
  const remaining = ids.filter((id) => {
    const b = gs.balls.find((x) => x.id === id);
    return b && !b.pocketed;
  });

  if (remaining.length === 0) {
    tagEl.className = 'group-tag eight';
    tagEl.textContent = '击打黑 8';
    const eight = gs.balls.find((x) => x.id === 8);
    containerEl.appendChild(createMiniBallEl(8, !eight || eight.pocketed));
  } else {
    tagEl.className = `group-tag ${group}`;
    tagEl.textContent = group === 'solids' ? '全色 (1-7)' : '花色 (9-15)';
    for (const id of ids) {
      const b = gs.balls.find((x) => x.id === id);
      containerEl.appendChild(createMiniBallEl(id, !b || b.pocketed));
    }
  }
}

function createMiniBallEl(id, pocketed) {
  const def = BALL_DEFS[id];
  const div = document.createElement('div');
  div.className = `mini-ball${def.stripe ? ' stripe' : ''}${pocketed ? ' pocketed' : ''}`;
  if (def.stripe) {
    div.style.setProperty('--stripe-color', def.color);
  } else {
    div.style.background = def.color;
  }
  const span = document.createElement('span');
  span.textContent = def.label;
  div.appendChild(span);
  return div;
}

function updateControlsVisibility() {
  const canCtrl = canLocalPlayerControl();
  const isOnlinePlaying = appState.playType === 'online' && appState.room?.status === 'playing' && (appState.mySeat === 0 || appState.mySeat === 1);
  const isPractice = appState.playType === 'practice';

  const showReposition = canCtrl && appState.gameState.ballInHand && !appState.isPlacingBall;
  els.repositionBtn.classList.toggle('hidden', !showReposition);
  els.practiceResetBtn.classList.toggle('hidden', !isPractice);
  els.practiceBihBtn.classList.toggle('hidden', !isPractice);
  els.forfeitBtn.classList.toggle('hidden', !isOnlinePlaying);
  els.mRepositionBtn.classList.toggle('hidden', !showReposition);
  els.mPracticeResetBtn.classList.toggle('hidden', !isPractice);
  els.mPracticeBihBtn.classList.toggle('hidden', !isPractice);
  els.mForfeitBtn.classList.toggle('hidden', !isOnlinePlaying);
  els.aimLockBtn.disabled = !canCtrl || appState.isPlacingBall;
  els.nudgeLeftBtn.disabled = !canCtrl || appState.isPlacingBall;
  els.nudgeRightBtn.disabled = !canCtrl || appState.isPlacingBall;
}

function updatePowerUI(power) {
  const pct = Math.round(power * 100);
  els.powerPct.textContent = `${pct}%`;
  els.powerFill.style.height = `${pct}%`;
  if (els.powerCueHandle) {
    // Slide mini cue stick downward smoothly inside the left rail as power increases
    const trackH = els.powerTrack.clientHeight || 260;
    const travel = Math.max(80, trackH - 46);
    els.powerCueHandle.style.top = `${8 + power * travel}px`;
  }
  if (pct === 0) {
    els.powerKnob.textContent = '下拉出杆';
  } else if (pct < 4) {
    els.powerKnob.textContent = '松手取消';
  } else {
    els.powerKnob.textContent = `松手 ${pct}%`;
  }
}

function updateSpinUI(spinX, spinY) {
  // Note: visual dot Y: +spinY (topspin) is UP (smaller CSS top%)
  const leftPct = 50 + spinX * 42;
  const topPct = 50 - spinY * 42;
  els.spinDot.style.left = `${leftPct}%`;
  els.spinDot.style.top = `${topPct}%`;

  const parts = [];
  if (spinY > 0.14) parts.push('高杆');
  else if (spinY < -0.14) parts.push('低杆');
  if (spinX < -0.14) parts.push('左塞');
  else if (spinX > 0.14) parts.push('右塞');
  els.spinReadout.textContent = parts.length > 0 ? parts.join(' + ') : '中心定杆';
}

function showResultModal() {
  const gs = appState.gameState;
  const winSeat = gs.winner;
  const winName = appState.playerNames[winSeat] || '球手';

  let title = `${winName} 获胜！`;
  let trophy = '🏆';
  if (appState.playType === 'online' && (appState.mySeat === 0 || appState.mySeat === 1)) {
    const iWon = winSeat === appState.mySeat;
    title = iWon ? '你赢得了比赛！' : '惜败，再战一局！';
    trophy = iWon ? '🏆' : '🎱';
  } else if (appState.playType === 'ai') {
    const iWon = winSeat === 0;
    title = iWon ? '击败 AI 获胜！' : 'AI 赢得本局！';
    trophy = iWon ? '🏆' : '🤖';
  }

  els.resultTrophy.textContent = trophy;
  els.resultTitle.textContent = title;
  els.resultReason.textContent = WIN_REASON_TEXT[gs.winReason] || '本局比赛结束';
  els.resultScoreLine.textContent = `${appState.playerNames[0]}  ${appState.scores[0]} : ${appState.scores[1]}  ${appState.playerNames[1]}`;

  if (appState.playType === 'online') {
    const myPlayer = appState.room?.players[appState.mySeat];
    if (appState.mySeat === 'spectator') {
      els.rematchBtn.classList.add('hidden');
    } else {
      els.rematchBtn.classList.remove('hidden');
      els.rematchBtn.disabled = !!myPlayer?.rematchReady;
      els.rematchBtn.textContent = myPlayer?.rematchReady ? '⏳ 等待对手确认...' : '🔄 再来一局';
    }
  } else {
    els.rematchBtn.classList.remove('hidden');
    els.rematchBtn.disabled = false;
    els.rematchBtn.textContent = '🔄 再来一局';
  }

  els.resultModal.classList.remove('hidden');
}

function openLobby() {
  els.lobbyCloseBtn.classList.toggle('hidden', appState.playType === 'demo');
  els.lobbyModal.classList.remove('hidden');
  network.listRooms();
}

function renderPublicRooms(rooms) {
  els.publicRoomsList.innerHTML = '';
  if (!rooms || rooms.length === 0) {
    const div = document.createElement('div');
    div.className = 'empty-hint';
    div.textContent = '暂无公开房间，快创建一个邀请好友吧';
    els.publicRoomsList.appendChild(div);
    return;
  }

  for (const r of rooms) {
    const row = document.createElement('div');
    row.className = 'room-row';

    const info = document.createElement('div');
    info.className = 'room-row-info';
    const hostName = r.players[0]?.name || r.players[1]?.name || '球手';
    const modeText = r.mode === GAME_MODES.NINE_BALL ? '9球' : '8球';
    const statusText = r.status === 'waiting' ? '等待对手 (1/2)' : '对战中 (可观战)';

    const title = document.createElement('div');
    title.className = 'room-row-title';
    title.textContent = `[${r.code}] ${hostName} 的${modeText}房`;

    const sub = document.createElement('div');
    sub.className = 'room-row-sub';
    sub.textContent = statusText;

    info.appendChild(title);
    info.appendChild(sub);

    const btn = document.createElement('button');
    btn.className = r.status === 'waiting' ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm';
    btn.textContent = r.status === 'waiting' ? '加入' : '观战';
    btn.addEventListener('click', () => {
      audio.unlock();
      network.joinRoom(r.code, getNickname());
    });

    row.appendChild(info);
    row.appendChild(btn);
    els.publicRoomsList.appendChild(row);
  }
}

function renderChatHistory(list) {
  els.chatMessages.innerHTML = '';
  for (const item of list) appendChatMessage(item);
}

function appendChatMessage(msg) {
  const div = document.createElement('div');
  div.className = `chat-item${msg.seat === 'system' ? ' system' : ''}`;
  if (msg.seat === 'system') {
    div.textContent = msg.text;
  } else {
    const author = document.createElement('span');
    author.className = 'chat-author';
    author.textContent = `${msg.name}:`;
    const body = document.createElement('span');
    body.textContent = msg.text;
    div.appendChild(author);
    div.appendChild(body);
  }
  els.chatMessages.appendChild(div);
  els.chatMessages.scrollTop = els.chatMessages.scrollHeight;
}

function sync3DOverviewUI() {
  const isOv = renderer3d.overviewMode;
  els.overview3dBtn.classList.toggle('active', isOv);
  els.overview3dBtn.textContent = isOv ? '👁 瞄准视角' : '👁 俯瞰';
  els.mOverviewBtn.textContent = isOv ? '👁 切回低姿瞄准' : '👁 3D 俯瞰全景';
}

function toggle3DOverview() {
  if (appState.viewMode !== '3d') return;
  renderer3d.toggleOverview();
  sync3DOverviewUI();
}

function setViewMode(mode, silent = false) {
  const next = mode === '3d' ? '3d' : '2d';
  appState.viewMode = next;
  localStorage.setItem('billiards_view_mode', next);

  const is3D = next === '3d';
  els.viewModeBtn.textContent = is3D ? '🗺 2D俯视' : '🧊 3D视角';
  els.viewModeBtn.classList.toggle('active', is3D);
  els.mViewModeBtn.textContent = is3D ? '🗺 切回 2D 俯视' : '🧊 切换为 3D 实景';
  els.mOverviewBtn.classList.toggle('hidden', !is3D);
  els.view3dFloat.classList.toggle('hidden', !is3D);

  if (els.viewSelector) {
    for (const b of els.viewSelector.querySelectorAll('.seg-btn')) {
      b.classList.toggle('active', b.dataset.view === next);
    }
  }

  if (is3D) {
    renderer3d.setOverview(false);
    renderer3d._camInitialized = false;
    renderer3d.resize();
  } else {
    renderer.resize();
  }
  sync3DOverviewUI();

  if (!silent) {
    showToast(
      is3D
        ? '已切换 3D 真实打球视角：左右滑瞄准、上下滑调高低、点球快速对准'
        : '已切回 2D 经典俯视视角',
      'info',
      2400
    );
  }
}

// --- Bind Interactive Controls ---
function bindUIEvents() {
  // Restore saved nickname
  const savedNick = localStorage.getItem('billiards_nick');
  if (savedNick) els.nicknameInput.value = savedNick;

  // Mobile Folded Tools Dropdown (⋯) + Mobile Landscape Layout Sync (Desktop untouched!)
  const closeMoreMenu = () => els.mobileMoreMenu.classList.add('hidden');
  els.mobileMoreBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    els.mobileMoreMenu.classList.toggle('hidden');
  });
  document.addEventListener('pointerdown', (e) => {
    if (els.mobileMoreMenu.classList.contains('hidden')) return;
    if (!els.mobileMoreMenu.contains(e.target) && e.target !== els.mobileMoreBtn) {
      closeMoreMenu();
    }
  });

  // Detect phone in landscape orientation (without ever affecting desktop!)
  const mobileLandscapeMQ = window.matchMedia(
    '(orientation: landscape) and (max-height: 520px), (orientation: landscape) and (pointer: coarse) and (max-width: 960px)'
  );
  const syncMobileLandscapeLayout = () => {
    const isMobLand = mobileLandscapeMQ.matches;
    document.body.classList.toggle('is-mobile-landscape', isMobLand);
    if (isMobLand) {
      if (els.spinPad.parentElement !== els.landscapeSpinSlot) {
        els.landscapeSpinSlot.appendChild(els.spinPad);
      }
    } else if (els.spinPad.parentElement !== els.spinSection) {
      els.spinSection.prepend(els.spinPad);
    }
    if (appState.viewMode === '3d') renderer3d.resize();
    else renderer.resize();
  };
  syncMobileLandscapeLayout();
  mobileLandscapeMQ.addEventListener?.('change', syncMobileLandscapeLayout);
  window.addEventListener('orientationchange', () => {
    setTimeout(syncMobileLandscapeLayout, 140);
  });

  // Fullscreen button (Native Fullscreen API on Android/Desktop; guided PWA steps on iPhone Safari)
  const isStandalone = window.navigator.standalone === true
    || window.matchMedia?.('(display-mode: standalone)')?.matches;
  const triggerFullscreen = async () => {
    closeMoreMenu();
    const docEl = document.documentElement;
    const reqFs = docEl.requestFullscreen || docEl.webkitRequestFullscreen;
    const exitFs = document.exitFullscreen || document.webkitExitFullscreen;
    if (document.fullscreenElement || document.webkitFullscreenElement) {
      try { await exitFs?.call(document); } catch {}
      return;
    }
    if (reqFs) {
      try {
        await reqFs.call(docEl);
        return;
      } catch {
        // Fall through to iOS Safari guide if blocked
      }
    }
    els.iosFsModal.classList.remove('hidden');
  };
  if (isStandalone) {
    els.fullscreenBtn.classList.add('hidden');
    els.mFullscreenBtn.classList.add('hidden');
  } else {
    const syncFsLabel = () => {
      const inFs = !!(document.fullscreenElement || document.webkitFullscreenElement);
      els.fullscreenBtn.textContent = inFs ? '✕ 退出全屏' : '⛶ 全屏';
      els.mFullscreenBtn.textContent = inFs ? '✕ 退出全屏' : '⛶ 全屏游玩';
    };
    document.addEventListener('fullscreenchange', syncFsLabel);
    document.addEventListener('webkitfullscreenchange', syncFsLabel);
    els.fullscreenBtn.addEventListener('click', triggerFullscreen);
    els.mFullscreenBtn.addEventListener('click', triggerFullscreen);
  }
  const closeIosFs = () => els.iosFsModal.classList.add('hidden');
  els.iosFsCloseBtn.addEventListener('click', closeIosFs);
  els.iosFsOkBtn.addEventListener('click', closeIosFs);

  // 2D / 3D Perspective Switcher & 3D Overview Controls
  setViewMode(appState.viewMode, true);
  const toggleViewMode = () => {
    closeMoreMenu();
    setViewMode(appState.viewMode === '3d' ? '2d' : '3d');
  };
  els.viewModeBtn.addEventListener('click', toggleViewMode);
  els.mViewModeBtn.addEventListener('click', toggleViewMode);
  els.quick2dBtn.addEventListener('click', () => setViewMode('2d'));
  els.overview3dBtn.addEventListener('click', toggle3DOverview);
  els.mOverviewBtn.addEventListener('click', () => { closeMoreMenu(); toggle3DOverview(); });
  els.viewSelector?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-view]');
    if (!btn) return;
    setViewMode(btn.dataset.view, true);
  });

  // Theme button
  const cycleTheme = () => {
    closeMoreMenu();
    const idx = (THEME_ORDER.indexOf(renderer.themeKey) + 1) % THEME_ORDER.length;
    const nextKey = THEME_ORDER[idx];
    renderer.setTheme(nextKey);
    showToast(`台呢主题：${FELT_THEMES[nextKey].name}`, 'info', 1400);
  };
  els.themeBtn.addEventListener('click', cycleTheme);
  els.mThemeBtn.addEventListener('click', cycleTheme);

  // Aim guide toggle
  const syncGuideBtn = () => {
    els.guideBtn.classList.toggle('active', appState.showAimGuide);
    els.mGuideBtn.textContent = appState.showAimGuide ? '🎯 瞄准辅助线：开' : '🎯 瞄准辅助线：关';
  };
  syncGuideBtn();
  const toggleGuide = () => {
    closeMoreMenu();
    appState.showAimGuide = !appState.showAimGuide;
    localStorage.setItem('billiards_guide', appState.showAimGuide ? '1' : '0');
    syncGuideBtn();
    showToast(appState.showAimGuide ? '已开启瞄准辅助线' : '已关闭瞄准辅助线（硬核模式）', 'info', 1500);
  };
  els.guideBtn.addEventListener('click', toggleGuide);
  els.mGuideBtn.addEventListener('click', toggleGuide);

  // Mute button
  const syncMuteBtn = () => {
    els.muteBtn.textContent = audio.muted ? '🔇' : '🔊';
    els.mMuteBtn.textContent = audio.muted ? '🔇 音效：关' : '🔊 音效：开';
  };
  syncMuteBtn();
  const toggleMute = () => {
    closeMoreMenu();
    audio.toggleMute();
    syncMuteBtn();
  };
  els.muteBtn.addEventListener('click', toggleMute);
  els.mMuteBtn.addEventListener('click', toggleMute);

  // Menu & lobby close
  els.menuBtn.addEventListener('click', () => openLobby());
  els.mMenuBtn.addEventListener('click', () => { closeMoreMenu(); openLobby(); });
  els.mLockBtn.addEventListener('click', () => {
    closeMoreMenu();
    if (!canLocalPlayerControl() || appState.isPlacingBall) return;
    input.toggleLock();
  });
  els.mRepositionBtn.addEventListener('click', () => { closeMoreMenu(); els.repositionBtn.click(); });
  els.mPracticeResetBtn.addEventListener('click', () => { closeMoreMenu(); els.practiceResetBtn.click(); });
  els.mPracticeBihBtn.addEventListener('click', () => { closeMoreMenu(); els.practiceBihBtn.click(); });
  els.mForfeitBtn.addEventListener('click', () => { closeMoreMenu(); els.forfeitBtn.click(); });
  els.lobbyCloseBtn.addEventListener('click', () => els.lobbyModal.classList.add('hidden'));

  // Room invite copy buttons (automatically embeds 2-hour signed friend pass when ACCESS_KEY is active)
  const copyInviteLink = async () => {
    if (!appState.room) return;
    let inviteToken = null;
    try {
      const res = await fetch(`./api/invite?room=${encodeURIComponent(appState.room.code)}`);
      if (res.ok) {
        const data = await res.json();
        inviteToken = data.inviteToken || null;
      }
    } catch {
      // fall back to basic room link
    }
    const url = getInviteUrl(inviteToken);
    const ok = await copyTextSafe(url);
    const suffix = inviteToken ? '（好友免输口令，2小时有效）' : '';
    showToast(ok ? `已复制好友邀请链接${suffix}！` : `请复制链接：${url}`, 'good', 2800);
  };
  const copyRoomCode = async () => {
    if (!appState.room) return;
    const ok = await copyTextSafe(appState.room.code);
    showToast(ok ? `已复制房间号：${appState.room.code}` : `房间号：${appState.room.code}`, 'good', 2200);
  };
  els.roomCodeBtn.addEventListener('click', copyInviteLink);
  els.waitingCopyLinkBtn.addEventListener('click', copyInviteLink);
  els.waitingCopyCodeBtn.addEventListener('click', copyRoomCode);

  // Chat drawer & emotes
  els.chatToggleBtn.addEventListener('click', () => {
    const open = els.chatDrawer.classList.toggle('hidden');
    if (!open) {
      appState.unreadChat = 0;
      els.chatUnreadDot.classList.add('hidden');
      els.chatMessages.scrollTop = els.chatMessages.scrollHeight;
    }
    renderer.resize();
  });
  els.chatCloseBtn.addEventListener('click', () => {
    els.chatDrawer.classList.add('hidden');
    renderer.resize();
  });
  els.chatForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = els.chatInput.value.trim();
    if (!text) return;
    network.sendChat(text);
    els.chatInput.value = '';
  });
  els.emoteBar.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-emote]');
    if (!btn) return;
    network.sendEmote(btn.dataset.emote);
  });

  // Spin / English Pad (Mouse + Touch)
  let spinDragging = false;
  const updateSpinFromPointer = (e) => {
    const rect = els.spinPad.getBoundingClientRect();
    const nx = ((e.clientX - rect.left) / rect.width - 0.5) * 2;
    const ny = -((e.clientY - rect.top) / rect.height - 0.5) * 2;
    input.setSpin(nx * 0.9, ny * 0.9);
    updateSpinUI(input.spinX, input.spinY);
  };
  els.spinPad.addEventListener('pointerdown', (e) => {
    audio.unlock();
    spinDragging = true;
    try { els.spinPad.setPointerCapture(e.pointerId); } catch {}
    updateSpinFromPointer(e);
  });
  els.spinPad.addEventListener('pointermove', (e) => {
    if (!spinDragging) return;
    updateSpinFromPointer(e);
  });
  const endSpin = () => { spinDragging = false; };
  els.spinPad.addEventListener('pointerup', endSpin);
  els.spinPad.addEventListener('pointercancel', endSpin);
  els.spinResetBtn.addEventListener('click', () => {
    input.resetSpin();
    updateSpinUI(0, 0);
  });
  els.spinPad.addEventListener('dblclick', () => {
    input.resetSpin();
    updateSpinUI(0, 0);
    showToast('击球点已重置居中', 'info', 1000);
  });

  // Left-side Vertical Cue Pull Rail (press & pull downward to charge, slide back up to cancel, release to shoot!)
  let barCharging = false;
  let barPower = 0;
  let barStartY = 0;
  const calcVerticalPull = (clientY) => {
    const rect = els.powerTrack.getBoundingClientRect();
    const maxPull = Math.max(95, rect.height * 0.78);
    const delta = clientY - barStartY;
    return Math.max(0, Math.min(1, delta / maxPull));
  };
  els.powerTrack.addEventListener('pointerdown', (e) => {
    audio.unlock();
    if (!canLocalPlayerControl() || appState.isPlacingBall) return;
    barCharging = true;
    barStartY = e.clientY;
    barPower = 0;
    try { els.powerTrack.setPointerCapture(e.pointerId); } catch {}
    input.power = 0;
    updatePowerUI(0);
    if (appState.playType === 'online') network.sendAimUpdate(input.getAimState());
  });
  els.powerTrack.addEventListener('pointermove', (e) => {
    if (!barCharging) return;
    barPower = calcVerticalPull(e.clientY);
    input.power = barPower;
    updatePowerUI(barPower);
    if (appState.playType === 'online') network.sendAimUpdate(input.getAimState());
  });
  const releaseBar = () => {
    if (!barCharging) return;
    barCharging = false;
    const p = barPower;
    barPower = 0;
    input.power = 0;
    updatePowerUI(0);
    if (p >= 0.04 && canLocalPlayerControl() && !appState.isPlacingBall) {
      input.setLocked(false);
      const gear = POWER_GEARS[appState.powerGearIndex] || POWER_GEARS[0];
      handleLocalShoot({
        angle: input.angle,
        power: p,
        powerBoost: gear.boost,
        spinX: input.spinX,
        spinY: input.spinY,
      });
    } else if (appState.playType === 'online') {
      network.sendAimUpdate(input.getAimState());
    }
  };
  els.powerTrack.addEventListener('pointerup', releaseBar);
  els.powerTrack.addEventListener('pointercancel', () => {
    barCharging = false;
    barPower = 0;
    input.power = 0;
    updatePowerUI(0);
  });

  // Adjustable Shot Power Cap toggle (标准 1.0x / 强力 1.2x / 超强 1.4x)
  const syncPowerGearUI = () => {
    const gear = POWER_GEARS[appState.powerGearIndex] || POWER_GEARS[0];
    els.powerBoostBtn.textContent = gear.label;
    els.powerBoostBtn.className = `power-boost-btn${gear.cls ? ' ' + gear.cls : ''}`;
  };
  syncPowerGearUI();
  els.powerBoostBtn.addEventListener('click', () => {
    appState.powerGearIndex = (appState.powerGearIndex + 1) % POWER_GEARS.length;
    const gear = POWER_GEARS[appState.powerGearIndex];
    localStorage.setItem('billiards_power_gear', gear.key);
    syncPowerGearUI();
    showToast(`击球力度上限：${gear.label}（${gear.boost.toFixed(1)}x）`, 'info', 1400);
  });

  // Right-side Tactile Precision Aiming Scroll Wheel (drag up/down or mouse wheel!)
  let wheelDragging = false;
  let wheelLastY = 0;
  let wheelDrumOffset = 0;
  let wheelUltraFine = false;

  const rotateByWheel = (deltaY) => {
    if (!canLocalPlayerControl() || appState.isPlacingBall) return;
    // Standard: ~0.04 deg/px; Ultra-fine: ~0.013 deg/px for pinpoint long-table cut shots
    const radPerPx = wheelUltraFine ? 0.00023 : 0.00072;
    input.setAngle(input.angle + deltaY * radPerPx);
    wheelDrumOffset = (wheelDrumOffset + deltaY) % 11;
    els.aimWheelDrum.style.backgroundPositionY = `${wheelDrumOffset}px`;
  };

  els.aimWheelTrack.addEventListener('pointerdown', (e) => {
    audio.unlock();
    if (!canLocalPlayerControl() || appState.isPlacingBall) return;
    wheelDragging = true;
    wheelLastY = e.clientY;
    els.aimWheelTrack.classList.add('dragging');
    try { els.aimWheelTrack.setPointerCapture(e.pointerId); } catch {}
  });
  els.aimWheelTrack.addEventListener('pointermove', (e) => {
    if (!wheelDragging) return;
    const dy = e.clientY - wheelLastY;
    wheelLastY = e.clientY;
    if (dy !== 0) rotateByWheel(dy);
  });
  const endWheel = () => {
    if (!wheelDragging) return;
    wheelDragging = false;
    els.aimWheelTrack.classList.remove('dragging');
  };
  els.aimWheelTrack.addEventListener('pointerup', endWheel);
  els.aimWheelTrack.addEventListener('pointercancel', endWheel);

  // Also support mouse scroll wheel directly over the aiming wheel
  els.aimWheelTrack.addEventListener('wheel', (e) => {
    if (!canLocalPlayerControl() || appState.isPlacingBall) return;
    e.preventDefault();
    rotateByWheel(Math.sign(e.deltaY) * (e.shiftKey ? 2 : 6));
  }, { passive: false });

  // Sensitivity toggle pill (微调 / 超细)
  els.wheelSensBtn.addEventListener('click', () => {
    wheelUltraFine = !wheelUltraFine;
    els.wheelSensBtn.classList.toggle('ultra', wheelUltraFine);
    els.wheelSensBtn.textContent = wheelUltraFine ? '超细' : '微调';
    showToast(wheelUltraFine ? '滚轮已切换为「超细精度」' : '滚轮已切换为「标准微调」', 'info', 1300);
  });

  // Precision Fine-Aim Nudge Buttons above/below wheel (tap or hold!)
  const bindNudge = (btn, dir) => {
    let holdTimer = null;
    let holdInterval = null;
    const step = (amount) => {
      if (!canLocalPlayerControl() || appState.isPlacingBall) return;
      const mult = wheelUltraFine ? 0.35 : 1;
      input.setAngle(input.angle + dir * amount * mult);
      wheelDrumOffset = (wheelDrumOffset + dir * 3) % 11;
      els.aimWheelDrum.style.backgroundPositionY = `${wheelDrumOffset}px`;
    };
    const stop = () => {
      clearTimeout(holdTimer);
      clearInterval(holdInterval);
      holdTimer = null;
      holdInterval = null;
    };
    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      audio.unlock();
      step(0.0025);
      holdTimer = setTimeout(() => {
        holdInterval = setInterval(() => step(0.0032), 35);
      }, 220);
    });
    btn.addEventListener('pointerup', stop);
    btn.addEventListener('pointerleave', stop);
    btn.addEventListener('pointercancel', stop);
  };
  bindNudge(els.nudgeLeftBtn, -1);
  bindNudge(els.nudgeRightBtn, 1);

  // Aim Lock & Contextual buttons
  els.aimLockBtn.addEventListener('click', () => {
    if (!canLocalPlayerControl() || appState.isPlacingBall) return;
    input.toggleLock();
  });

  els.repositionBtn.addEventListener('click', () => {
    if (!canLocalPlayerControl() || !appState.gameState.ballInHand) return;
    appState.isPlacingBall = true;
    const cue = appState.activeBalls.find((b) => b.id === 0);
    input.cuePreviewPos = cue ? { x: cue.x, y: cue.y } : { x: TABLE.HEAD_STRING_X, y: TABLE.CENTER_Y };
    updateControlsVisibility();
  });

  els.practiceResetBtn.addEventListener('click', () => {
    if (appState.playType !== 'practice') return;
    startOfflineGame('practice', GAME_MODES.PRACTICE);
  });

  els.practiceBihBtn.addEventListener('click', () => {
    if (appState.playType !== 'practice') return;
    appState.gameState.ballInHand = true;
    appState.gameState.kitchenOnly = false;
    appState.isPlacingBall = true;
    const cue = appState.activeBalls.find((b) => b.id === 0);
    input.cuePreviewPos = cue ? { x: cue.x, y: cue.y } : { x: TABLE.HEAD_STRING_X, y: TABLE.CENTER_Y };
    showToast('拖动/点击任意空白处摆放白球', 'info', 1800);
    updateControlsVisibility();
  });

  els.forfeitBtn.addEventListener('click', () => {
    if (appState.playType !== 'online') return;
    if (window.confirm('确定要认输结束本局吗？')) {
      network.sendForfeit();
    }
  });

  // Lobby selectors
  els.modeSelector.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-mode]');
    if (!btn) return;
    appState.selectedRuleMode = btn.dataset.mode;
    for (const b of els.modeSelector.querySelectorAll('.seg-btn')) {
      b.classList.toggle('active', b === btn);
    }
  });

  els.aiDiffSelector.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-diff]');
    if (!btn) return;
    appState.selectedAiDiff = btn.dataset.diff;
    for (const b of els.aiDiffSelector.querySelectorAll('.seg-btn')) {
      b.classList.toggle('active', b === btn);
    }
  });

  // Online lobby actions
  els.createRoomBtn.addEventListener('click', () => {
    audio.unlock();
    if (!network.connected) {
      showToast('正在连接服务器，请稍候...', 'foul', 1800);
      network.connect();
      return;
    }
    network.createRoom(getNickname(), appState.selectedRuleMode, els.publicRoomCheck.checked);
  });

  const doJoinByInput = () => {
    audio.unlock();
    const code = els.joinCodeInput.value.trim().toUpperCase();
    if (!code || code.length < 4) {
      showToast('请输入 6 位房间号', 'foul', 1600);
      return;
    }
    if (!network.connected) {
      showToast('正在连接服务器，请稍候...', 'foul', 1800);
      network.connect();
      return;
    }
    network.joinRoom(code, getNickname());
  };
  els.joinRoomBtn.addEventListener('click', doJoinByInput);
  els.joinCodeInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doJoinByInput();
  });
  els.refreshRoomsBtn.addEventListener('click', () => network.listRooms());

  els.inviteJoinNowBtn.addEventListener('click', () => {
    audio.unlock();
    if (!appState.pendingInviteCode) return;
    network.joinRoom(appState.pendingInviteCode, getNickname());
  });

  // Offline start buttons
  els.startAiBtn.addEventListener('click', () => startOfflineGame('ai', appState.selectedRuleMode));
  els.startLocalBtn.addEventListener('click', () => startOfflineGame('local', appState.selectedRuleMode));
  els.startPracticeBtn.addEventListener('click', () => startOfflineGame('practice', GAME_MODES.PRACTICE));

  // Result modal buttons
  els.rematchBtn.addEventListener('click', () => {
    if (appState.playType === 'online') {
      network.sendRematch();
      els.rematchBtn.disabled = true;
      els.rematchBtn.textContent = '⏳ 等待对手确认...';
    } else {
      const nextStarter = appState.gameState.winner === 0 ? 1 : 0;
      const mode = appState.gameState.mode;
      appState.gameState = createGameState(mode, nextStarter);
      appState.activeBalls = cloneBalls(appState.gameState.balls);
      renderer.resetBallRotations();
      els.resultModal.classList.add('hidden');
      appState.isPlacingBall = appState.gameState.ballInHand && canLocalPlayerControl();
      updateHUD();
      if (appState.playType === 'ai' && nextStarter === 1) {
        scheduleAiTurn();
      }
    }
  });

  els.resultMenuBtn.addEventListener('click', () => {
    els.resultModal.classList.add('hidden');
    openLobby();
  });

  // Desktop / Mobile PWA install prompt
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    appState.deferredInstallPrompt = e;
    els.installAppBtn.classList.remove('hidden');
    els.mInstallBtn.classList.remove('hidden');
  });
  const triggerInstall = async () => {
    closeMoreMenu();
    if (!appState.deferredInstallPrompt) return;
    appState.deferredInstallPrompt.prompt();
    await appState.deferredInstallPrompt.userChoice;
    appState.deferredInstallPrompt = null;
    els.installAppBtn.classList.add('hidden');
    els.mInstallBtn.classList.add('hidden');
  };
  els.installAppBtn.addEventListener('click', triggerInstall);
  els.mInstallBtn.addEventListener('click', triggerInstall);

  window.addEventListener('resize', syncMobileLandscapeLayout);
}

// --- Main 60/120fps Animation Loop ---
let lastFrameTime = performance.now();

function animationLoop(now) {
  const frameDt = Math.min(0.05, Math.max(0.001, (now - lastFrameTime) / 1000));
  lastFrameTime = now;

  // 1. Fixed-timestep 240Hz deterministic physics simulation
  if (appState.simulating) {
    appState.simAccum += frameDt;
    const dt = PHYSICS.FIXED_DT;
    let steps = 0;

    while (appState.simAccum >= dt && steps < 24) {
      appState.simAccum -= dt;
      steps++;
      appState.simElapsed += dt;

      // Remember pre-step ball coordinates for smooth pocket-drop animation
      const prevCoords = new Map();
      for (const b of appState.activeBalls) {
        if (!b.pocketed) prevCoords.set(b.id, { x: b.x, y: b.y });
      }

      const tickEvents = [];
      stepPhysics(appState.activeBalls, dt, tickEvents, appState.simElapsed);
      renderer.updateBallRotations(appState.activeBalls, dt);

      for (const ev of tickEvents) {
        appState.simEvents.push(ev);
        if (ev.type === 'ball') {
          audio.playBallHit(ev.impact);
          if (ev.impact > 180) {
            renderer.spawnHitSparks(ev.x, ev.y, Math.min(1, ev.impact / 900));
          }
        } else if (ev.type === 'rail') {
          audio.playRailHit(ev.impact);
        } else if (ev.type === 'pocket') {
          audio.playPocketDrop();
          const prev = prevCoords.get(ev.ballId);
          const p = POCKETS[ev.pocketId];
          if (prev && p) {
            renderer.spawnPocketAnimation(ev.ballId, prev.x, prev.y, p.x, p.y);
          }
        }
      }

      if (!areBallsMoving(appState.activeBalls) || appState.simElapsed >= 22) {
        finishLocalSimulation();
        break;
      }
    }
  }

  // 2. Smooth remote / AI cue interpolation
  if (appState.remoteAim.visible) {
    const smooth = Math.min(1, frameDt * 14);
    appState.remoteAim.angle = lerpAngle(appState.remoteAim.angle, appState.remoteAim.targetAngle, smooth);
    appState.remoteAim.power += (appState.remoteAim.targetPower - appState.remoteAim.power) * smooth;
  }

  // 3. Visual effects (particles, pocket drop animations, cue strike follow-through)
  renderer.updateEffects(frameDt);

  // 4. Render frame (2D top-down OR 3D real shooter perspective!)
  const legalTargets = appState.gameState.phase === 'playing'
    ? getLegalTargetIds(appState.gameState, appState.gameState.currentTurn)
    : [];

  const scene = {
    balls: appState.activeBalls,
    gameState: appState.gameState,
    aim: input.getAimState(),
    canControl: canLocalPlayerControl(),
    isPlacingBall: appState.isPlacingBall,
    cuePreviewPos: input.cuePreviewPos,
    legalTargets,
    remoteAim: appState.remoteAim,
    showAimGuide: appState.showAimGuide,
    simulating: appState.simulating || appState.waitingServerSettle,
  };

  if (appState.viewMode === '3d') {
    renderer3d.render(scene, frameDt);
  } else {
    renderer.render(scene);
  }

  requestAnimationFrame(animationLoop);
}

// --- Bootstrap ---
function init() {
  bindUIEvents();
  updateHUD();
  updateSpinUI(0, 0);
  updatePowerUI(0);

  // Check for room invite parameter (?room=XXXXXX)
  const params = new URLSearchParams(window.location.search);
  const inviteCode = (params.get('room') || '').trim().toUpperCase();
  if (inviteCode && inviteCode.length >= 4) {
    appState.pendingInviteCode = inviteCode;
    els.inviteRoomCode.textContent = inviteCode;
    els.joinCodeInput.value = inviteCode;
    els.inviteBanner.classList.remove('hidden');
  }

  // Register lightweight PWA service worker scoped to current path
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  network.connect();
  requestAnimationFrame(animationLoop);
}

init();
