/**
 * Authoritative rules engine for 8-Ball Pool, 9-Ball Pool, and Free Practice.
 * Pure deterministic logic shared across Node.js server and browser clients.
 */

import { GAME_MODES, TABLE } from './constants.js';
import {
  createRack,
  cloneBalls,
  findNearestValidSpot,
  respotBall,
  serializeBalls,
} from './physics.js';

export function getBallGroup(ballId) {
  if (ballId === 0) return 'cue';
  if (ballId === 8) return 'eight';
  if (ballId >= 1 && ballId <= 7) return 'solids';
  if (ballId >= 9 && ballId <= 15) return 'stripes';
  return 'unknown';
}

export function getRemainingByGroup(balls, group) {
  return balls
    .filter((b) => !b.pocketed && getBallGroup(b.id) === group)
    .map((b) => b.id);
}

export function getLowestObjectBallId(balls) {
  let lowest = Infinity;
  for (const b of balls) {
    if (!b.pocketed && b.id > 0 && b.id < lowest) {
      lowest = b.id;
    }
  }
  return Number.isFinite(lowest) ? lowest : null;
}

/**
 * Determine which object ball IDs are legal first-contact targets for `playerIndex`.
 */
export function getLegalTargetIds(state, playerIndex = state.currentTurn) {
  const { mode, balls, breakShot, tableOpen, groups } = state;

  if (mode === GAME_MODES.PRACTICE) {
    return balls.filter((b) => !b.pocketed && b.id > 0).map((b) => b.id);
  }

  if (mode === GAME_MODES.NINE_BALL) {
    const lowest = getLowestObjectBallId(balls);
    return lowest !== null ? [lowest] : [];
  }

  // 8-Ball
  if (breakShot || tableOpen || !groups[playerIndex]) {
    return balls
      .filter((b) => !b.pocketed && b.id > 0 && b.id !== 8)
      .map((b) => b.id);
  }

  const remaining = getRemainingByGroup(balls, groups[playerIndex]);
  if (remaining.length > 0) return remaining;

  // All group balls cleared -> shooting for the 8-ball
  const eight = balls.find((b) => b.id === 8);
  return eight && !eight.pocketed ? [8] : [];
}

/**
 * Create a fresh game state for a new match/rack.
 */
export function createGameState(mode = GAME_MODES.EIGHT_BALL, startingPlayer = 0) {
  const validMode = Object.values(GAME_MODES).includes(mode) ? mode : GAME_MODES.EIGHT_BALL;
  return {
    mode: validMode,
    balls: createRack(validMode),
    currentTurn: startingPlayer,
    breakShot: validMode !== GAME_MODES.PRACTICE,
    tableOpen: validMode === GAME_MODES.EIGHT_BALL,
    groups: [null, null], // [player0Group, player1Group]
    ballInHand: validMode !== GAME_MODES.PRACTICE, // Free cue ball placement in kitchen for break
    kitchenOnly: validMode !== GAME_MODES.PRACTICE,
    phase: 'playing', // 'playing' | 'finished'
    winner: null,
    winReason: null,
    shotCount: 0,
    pocketedOrder: [],
    lastSummary: null,
  };
}

/**
 * Build a clean serializable snapshot for clients / network sync.
 */
export function serializeGameState(state) {
  return {
    mode: state.mode,
    balls: serializeBalls(state.balls),
    currentTurn: state.currentTurn,
    breakShot: state.breakShot,
    tableOpen: state.tableOpen,
    groups: [...state.groups],
    ballInHand: state.ballInHand,
    kitchenOnly: state.kitchenOnly,
    phase: state.phase,
    winner: state.winner,
    winReason: state.winReason,
    shotCount: state.shotCount,
    pocketedOrder: [...state.pocketedOrder],
    lastSummary: state.lastSummary,
    legalTargets: getLegalTargetIds(state, state.currentTurn),
  };
}

/**
 * Evaluate the outcome of a simulated shot and return the updated next game state + summary.
 * Does NOT mutate the input `prevState`.
 */
export function evaluateShot(prevState, postBalls, events) {
  const next = {
    ...prevState,
    balls: cloneBalls(postBalls),
    groups: [...prevState.groups],
    pocketedOrder: [...prevState.pocketedOrder],
    shotCount: prevState.shotCount + 1,
    ballInHand: false,
    kitchenOnly: false,
  };

  const shooter = prevState.currentTurn;
  const opponent = shooter === 0 ? 1 : 0;
  const isBreak = prevState.breakShot;
  const legalTargets = getLegalTargetIds(prevState, shooter);

  // Extract shot statistics from ordered physics events
  let firstContactBallId = null;
  let firstContactIdx = -1;
  const pocketedIds = [];
  let scratched = false;
  let railAfterContact = false;
  const breakRailObjectBalls = new Set();

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (ev.type === 'ball') {
      if (firstContactIdx === -1 && (ev.a === 0 || ev.b === 0)) {
        firstContactIdx = i;
        firstContactBallId = ev.a === 0 ? ev.b : ev.a;
      }
    } else if (ev.type === 'rail') {
      if (firstContactIdx !== -1) {
        railAfterContact = true;
      }
      if (isBreak && ev.ballId !== 0) {
        breakRailObjectBalls.add(ev.ballId);
      }
    } else if (ev.type === 'pocket') {
      if (ev.ballId === 0) {
        scratched = true;
      } else if (!pocketedIds.includes(ev.ballId)) {
        pocketedIds.push(ev.ballId);
      }
    }
  }

  // Record newly pocketed object balls
  for (const id of pocketedIds) {
    if (!next.pocketedOrder.includes(id)) {
      next.pocketedOrder.push(id);
    }
  }

  // Practice mode: relaxed sandbox rules
  if (prevState.mode === GAME_MODES.PRACTICE) {
    if (scratched) {
      const cue = next.balls.find((b) => b.id === 0);
      const spot = findNearestValidSpot(next.balls, TABLE.HEAD_STRING_X, TABLE.CENTER_Y, false, 0);
      cue.pocketed = false;
      cue.x = spot.x;
      cue.y = spot.y;
      next.ballInHand = true;
    }
    const remainingObjects = next.balls.filter((b) => !b.pocketed && b.id > 0);
    if (remainingObjects.length === 0) {
      next.balls = createRack(GAME_MODES.PRACTICE);
      next.pocketedOrder = [];
      next.ballInHand = true;
    }
    next.lastSummary = {
      shooter,
      pocketedIds,
      scratched,
      foul: scratched ? 'scratch' : null,
      foulMessage: scratched ? '白球落袋，已重置为自由球' : null,
      groupAssigned: null,
      continueTurn: true,
      winner: null,
      winReason: null,
      respottedIds: [],
    };
    return next;
  }

  // Detect standard fouls
  let foul = null;
  let foulMessage = null;
  if (scratched) {
    foul = 'scratch';
    foulMessage = '白球落袋（洗袋犯规）';
  } else if (firstContactBallId === null) {
    foul = 'no_contact';
    foulMessage = '未击中任何目标球（空杆犯规）';
  } else if (!legalTargets.includes(firstContactBallId)) {
    foul = 'wrong_ball';
    foulMessage = prevState.mode === GAME_MODES.NINE_BALL
      ? `需先击中最小号球（${legalTargets[0]}号球）`
      : '未先击中己方目标球';
  } else if (pocketedIds.length === 0) {
    if (isBreak) {
      if (breakRailObjectBalls.size < 3) {
        foul = 'weak_break';
        foulMessage = '开球犯规：未进球且少于3颗目标球碰库';
      }
    } else if (!railAfterContact) {
      foul = 'no_rail';
      foulMessage = '犯规：击球后无球入袋且无球碰库';
    }
  }

  const respottedIds = [];
  let groupAssigned = null;
  let continueTurn = false;

  // Helper to return scratched cue ball cleanly onto the table
  const restoreCueBall = () => {
    const cue = next.balls.find((b) => b.id === 0);
    if (cue && cue.pocketed) {
      const spot = findNearestValidSpot(next.balls, TABLE.HEAD_STRING_X, TABLE.CENTER_Y, false, 0);
      cue.pocketed = false;
      cue.x = spot.x;
      cue.y = spot.y;
      cue.vx = cue.vy = cue.rvx = cue.rvy = cue.sz = 0;
    }
  };

  if (prevState.mode === GAME_MODES.NINE_BALL) {
    // 9-Ball evaluation
    next.breakShot = false;
    const ninePocketed = pocketedIds.includes(9);

    if (ninePocketed && !foul) {
      next.phase = 'finished';
      next.winner = shooter;
      next.winReason = isBreak ? 'nine_on_break' : 'nine_ball_win';
      continueTurn = false;
    } else {
      if (ninePocketed && foul) {
        // Re-spot 9-ball on a foul
        respotBall(next.balls, 9);
        respottedIds.push(9);
        next.pocketedOrder = next.pocketedOrder.filter((id) => id !== 9);
      }

      if (foul) {
        restoreCueBall();
        next.currentTurn = opponent;
        next.ballInHand = true;
        next.kitchenOnly = false;
        continueTurn = false;
      } else if (pocketedIds.length > 0) {
        next.currentTurn = shooter;
        continueTurn = true;
      } else {
        next.currentTurn = opponent;
        continueTurn = false;
      }
    }
  } else {
    // 8-Ball evaluation
    next.breakShot = false;
    const eightPocketed = pocketedIds.includes(8);
    const wasShootingForEight = !isBreak && !prevState.tableOpen && legalTargets.length === 1 && legalTargets[0] === 8;

    if (eightPocketed) {
      if (isBreak) {
        // Friendly WPA rule: 8-ball pocketed on break is re-spotted (not an instant loss)
        respotBall(next.balls, 8);
        respottedIds.push(8);
        next.pocketedOrder = next.pocketedOrder.filter((id) => id !== 8);
        const nonEightPocketed = pocketedIds.filter((id) => id !== 8);
        if (foul) {
          restoreCueBall();
          next.currentTurn = opponent;
          next.ballInHand = true;
          next.kitchenOnly = false;
        } else if (nonEightPocketed.length > 0) {
          next.currentTurn = shooter;
          continueTurn = true;
        } else {
          next.currentTurn = opponent;
        }
      } else if (wasShootingForEight && !foul) {
        // Legal winning 8-ball pot!
        next.phase = 'finished';
        next.winner = shooter;
        next.winReason = 'eight_ball_win';
      } else {
        // Early 8-ball or fouled while pocketing 8-ball -> opponent wins!
        restoreCueBall();
        next.phase = 'finished';
        next.winner = opponent;
        next.winReason = wasShootingForEight ? 'eight_ball_foul' : 'early_eight';
      }
    } else if (foul) {
      restoreCueBall();
      next.currentTurn = opponent;
      next.ballInHand = true;
      next.kitchenOnly = false;
      continueTurn = false;
    } else {
      // Legal shot without 8-ball pocketed
      if (isBreak) {
        // Table remains open after break even if solids/stripes dropped
        next.tableOpen = true;
        if (pocketedIds.length > 0) {
          next.currentTurn = shooter;
          continueTurn = true;
        } else {
          next.currentTurn = opponent;
        }
      } else if (prevState.tableOpen) {
        // First legal non-break pot assigns groups!
        const firstGroupBall = pocketedIds.find((id) => id !== 8);
        if (firstGroupBall !== undefined) {
          const assigned = getBallGroup(firstGroupBall);
          next.groups[shooter] = assigned;
          next.groups[opponent] = assigned === 'solids' ? 'stripes' : 'solids';
          next.tableOpen = false;
          groupAssigned = { player: shooter, group: assigned };
          next.currentTurn = shooter;
          continueTurn = true;
        } else {
          next.currentTurn = opponent;
        }
      } else {
        // Groups already assigned: keep turn if at least one of shooter's balls dropped
        const myGroup = prevState.groups[shooter];
        const pottedOwn = pocketedIds.some((id) => getBallGroup(id) === myGroup);
        if (pottedOwn) {
          next.currentTurn = shooter;
          continueTurn = true;
        } else {
          next.currentTurn = opponent;
        }
      }
    }
  }

  next.lastSummary = {
    shooter,
    pocketedIds,
    scratched,
    foul,
    foulMessage,
    groupAssigned,
    continueTurn,
    winner: next.winner,
    winReason: next.winReason,
    respottedIds,
  };

  return next;
}
