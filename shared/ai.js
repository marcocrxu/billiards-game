/**
 * Smart billiards AI opponent supporting 8-Ball and 9-Ball across 3 skill tiers.
 * Evaluates direct pots, cut angles, collision clearance, cushion kicks, and
 * validates top candidates via the exact shared physics + rules engine!
 */

import { TABLE, POCKETS, GAME_MODES } from './constants.js';
import {
  cloneBalls,
  simulateShot,
  isValidCuePlacement,
  findNearestValidSpot,
} from './physics.js';
import { getLegalTargetIds, evaluateShot, getBallGroup } from './rules.js';

const R = TABLE.BALL_RADIUS;
const DIAM = R * 2;

export const AI_DIFFICULTIES = Object.freeze({
  easy: {
    label: '休闲新手',
    angleJitterRad: 0.044, // ~2.5 deg
    powerJitter: 0.14,
    maxSimCandidates: 3,
    useSpin: false,
  },
  medium: {
    label: '标准球手',
    angleJitterRad: 0.015, // ~0.85 deg
    powerJitter: 0.06,
    maxSimCandidates: 7,
    useSpin: true,
  },
  hard: {
    label: '大师水准',
    angleJitterRad: 0.0035, // ~0.20 deg
    powerJitter: 0.025,
    maxSimCandidates: 12,
    useSpin: true,
  },
});

/**
 * Check if line segment (x1, y1) -> (x2, y2) stays clear of all unpocketed balls
 * except those in `ignoreIds`.
 */
function isSegmentClear(balls, x1, y1, x2, y2, ignoreIds, clearance = DIAM * 0.96) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return true;

  for (const b of balls) {
    if (b.pocketed || ignoreIds.includes(b.id)) continue;
    const t = Math.max(0, Math.min(1, ((b.x - x1) * dx + (b.y - y1) * dy) / lenSq));
    const px = x1 + t * dx;
    const py = y1 + t * dy;
    if (Math.hypot(b.x - px, b.y - py) < clearance) {
      return false;
    }
  }
  return true;
}

/**
 * Pocket target mouth point slightly inside the playfield for optimal aiming.
 */
function getPocketAimPoint(pocket) {
  if (pocket.corner) {
    const ix = pocket.x < 500 ? 12 : TABLE.WIDTH - 12;
    const iy = pocket.y < 250 ? 12 : TABLE.HEIGHT - 12;
    return { x: ix, y: iy };
  }
  return { x: pocket.x, y: pocket.y < 250 ? 6 : TABLE.HEIGHT - 6 };
}

/**
 * Choose smart Ball-in-Hand placement for the AI.
 */
export function chooseAiBallPlacement(state, difficulty = 'medium') {
  const { balls, kitchenOnly, breakShot } = state;
  if (breakShot || kitchenOnly) {
    // Classic slightly off-center break spot
    const yOffset = state.mode === GAME_MODES.NINE_BALL ? 35 : 0;
    return findNearestValidSpot(balls, TABLE.HEAD_STRING_X - 4, TABLE.CENTER_Y + yOffset, true, 0);
  }

  const legalIds = getLegalTargetIds(state, state.currentTurn);
  let bestSpot = null;
  let bestScore = -Infinity;

  for (const targetId of legalIds) {
    const target = balls.find((b) => b.id === targetId && !b.pocketed);
    if (!target) continue;

    for (const pocket of POCKETS) {
      const aim = getPocketAimPoint(pocket);
      const dx = aim.x - target.x;
      const dy = aim.y - target.y;
      const distTP = Math.hypot(dx, dy);
      if (distTP < 10) continue;
      const ux = dx / distTP;
      const uy = dy / distTP;

      if (!isSegmentClear(balls, target.x, target.y, aim.x, aim.y, [0, target.id])) {
        continue;
      }

      // Place cue ball straight behind target along the potting line
      for (const standoff of [110, 175, 240, 75]) {
        const cx = target.x - ux * (DIAM + standoff);
        const cy = target.y - uy * (DIAM + standoff);
        if (!isValidCuePlacement(balls, cx, cy, false)) continue;
        if (!isSegmentClear(balls, cx, cy, target.x - ux * DIAM, target.y - uy * DIAM, [0, target.id])) {
          continue;
        }
        const score = 1000 - distTP * 0.7 - Math.abs(standoff - 140) * 0.5 + (pocket.corner ? 45 : 0);
        if (score > bestScore) {
          bestScore = score;
          bestSpot = { x: cx, y: cy };
        }
      }
    }
  }

  if (bestSpot) return bestSpot;
  return findNearestValidSpot(balls, TABLE.HEAD_STRING_X, TABLE.CENTER_Y, false, 0);
}

/**
 * Compute an AI shot `{ angle, power, spinX, spinY, cuePlacement? }` for `state`.
 */
export function chooseAiShot(state, difficulty = 'medium', rng = Math.random) {
  const cfg = AI_DIFFICULTIES[difficulty] || AI_DIFFICULTIES.medium;
  const workingState = {
    ...state,
    balls: cloneBalls(state.balls),
  };

  let cuePlacement = null;
  if (workingState.ballInHand) {
    cuePlacement = chooseAiBallPlacement(workingState, difficulty);
    const cue = workingState.balls.find((b) => b.id === 0);
    if (cue) {
      cue.pocketed = false;
      cue.x = cuePlacement.x;
      cue.y = cuePlacement.y;
    }
  }

  const cue = workingState.balls.find((b) => b.id === 0);
  if (!cue || cue.pocketed) {
    return { angle: 0, power: 0.5, spinX: 0, spinY: 0, cuePlacement };
  }

  // 1. Break shot
  if (workingState.breakShot) {
    const apex = workingState.balls.find((b) => b.id === 1 && !b.pocketed)
      || workingState.balls.find((b) => b.id > 0 && !b.pocketed);
    const baseAngle = apex ? Math.atan2(apex.y - cue.y, apex.x - cue.x) : 0;
    const jitter = (rng() - 0.5) * 0.025;
    return {
      angle: baseAngle + jitter,
      power: 0.94 + rng() * 0.06,
      spinX: 0,
      spinY: 0.15,
      cuePlacement,
    };
  }

  const legalIds = getLegalTargetIds(workingState, workingState.currentTurn);
  const candidates = [];

  // 2. Enumerate direct potting shots
  for (const targetId of legalIds) {
    const target = workingState.balls.find((b) => b.id === targetId && !b.pocketed);
    if (!target) continue;

    for (const pocket of POCKETS) {
      const aim = getPocketAimPoint(pocket);
      const tpx = aim.x - target.x;
      const tpy = aim.y - target.y;
      const distTP = Math.hypot(tpx, tpy);
      if (distTP < 1) continue;
      const tpUx = tpx / distTP;
      const tpUy = tpy / distTP;

      // Exact ghost ball center
      const gx = target.x - tpUx * DIAM;
      const gy = target.y - tpUy * DIAM;

      if (gx < R || gx > TABLE.WIDTH - R || gy < R || gy > TABLE.HEIGHT - R) continue;

      const cgx = gx - cue.x;
      const cgy = gy - cue.y;
      const distCG = Math.hypot(cgx, cgy);
      if (distCG < 4) continue;
      const cgUx = cgx / distCG;
      const cgUy = cgy / distCG;

      // Alignment = cos(cut angle)
      const alignment = cgUx * tpUx + cgUy * tpUy;
      if (alignment < 0.16) continue;

      const clearCue = isSegmentClear(workingState.balls, cue.x, cue.y, gx, gy, [0, target.id], DIAM * 0.95);
      const clearTarget = isSegmentClear(workingState.balls, target.x, target.y, aim.x, aim.y, [0, target.id], DIAM * 0.94);
      if (!clearCue || !clearTarget) continue;

      // Estimate ideal power based on distance and cut angle
      const totalDist = distCG + distTP / Math.max(0.32, alignment);
      const power = Math.max(0.24, Math.min(0.86, 0.22 + totalDist / 1380));
      const angle = Math.atan2(cgy, cgx);

      // Gentle topspin or stun on medium/hard
      let spinY = 0;
      if (cfg.useSpin && alignment > 0.7) {
        spinY = distCG > 300 ? 0.15 : -0.15;
      }

      const heuristic =
        alignment * 480
        - distCG * 0.22
        - distTP * 0.34
        + (pocket.corner ? 38 : 0);

      candidates.push({
        angle,
        power,
        spinX: 0,
        spinY,
        targetId,
        heuristic,
      });
    }
  }

  candidates.sort((a, b) => b.heuristic - a.heuristic);

  // 3. Verify top candidates via exact deterministic physics simulation!
  let bestVerified = null;
  let bestSimScore = -Infinity;
  const toCheck = candidates.slice(0, cfg.maxSimCandidates);

  for (const cand of toCheck) {
    const sim = simulateShot(workingState.balls, cand, true);
    const nextState = evaluateShot(workingState, sim.balls, sim.events);
    const sum = nextState.lastSummary;

    let simScore = cand.heuristic * 0.15;
    if (nextState.phase === 'finished') {
      if (nextState.winner === workingState.currentTurn) {
        simScore += 5000;
      } else {
        simScore -= 5000;
      }
    } else if (sum.foul) {
      simScore -= 1200;
    } else if (sum.continueTurn) {
      simScore += 900 + sum.pocketedIds.length * 140;
      // Bonus if cue ball ends near middle of table for next shot
      const newCue = sim.balls.find((b) => b.id === 0);
      if (newCue && !newCue.pocketed) {
        const centerDist = Math.hypot(newCue.x - TABLE.CENTER_X, newCue.y - TABLE.CENTER_Y);
        simScore -= centerDist * 0.15;
      }
    } else {
      simScore += 50;
    }

    if (simScore > bestSimScore) {
      bestSimScore = simScore;
      bestVerified = cand;
    }
  }

  // 4. Fallback: if no direct pot succeeded (or snookered), try direct hits & 1-rail kicks
  if (!bestVerified || bestSimScore < 0) {
    const fallbackCandidates = [];

    for (const targetId of legalIds) {
      const target = workingState.balls.find((b) => b.id === targetId && !b.pocketed);
      if (!target) continue;

      // Direct hit to legal ball
      const directAngle = Math.atan2(target.y - cue.y, target.x - cue.x);
      if (isSegmentClear(workingState.balls, cue.x, cue.y, target.x, target.y, [0, target.id], DIAM * 0.92)) {
        fallbackCandidates.push({ angle: directAngle, power: 0.48, spinX: 0, spinY: 0 });
        fallbackCandidates.push({ angle: directAngle + 0.04, power: 0.56, spinX: 0, spinY: 0 });
        fallbackCandidates.push({ angle: directAngle - 0.04, power: 0.56, spinX: 0, spinY: 0 });
      }

      // 1-cushion mirror kick shots (escape snookers!)
      const mirrors = [
        { x: target.x, y: 2 * R - target.y }, // Top rail
        { x: target.x, y: 2 * (TABLE.HEIGHT - R) - target.y }, // Bottom rail
        { x: 2 * R - target.x, y: target.y }, // Left rail
        { x: 2 * (TABLE.WIDTH - R) - target.x, y: target.y }, // Right rail
      ];
      for (const m of mirrors) {
        fallbackCandidates.push({
          angle: Math.atan2(m.y - cue.y, m.x - cue.x),
          power: 0.62,
          spinX: 0,
          spinY: 0,
        });
      }
    }

    for (const cand of fallbackCandidates.slice(0, 14)) {
      const sim = simulateShot(workingState.balls, cand, true);
      const nextState = evaluateShot(workingState, sim.balls, sim.events);
      const sum = nextState.lastSummary;

      let score = 0;
      if (nextState.phase === 'finished') {
        score = nextState.winner === workingState.currentTurn ? 4000 : -4000;
      } else if (sum.foul) {
        score = -800;
      } else if (sum.continueTurn) {
        score = 800;
      } else {
        score = 200;
      }

      if (score > bestSimScore) {
        bestSimScore = score;
        bestVerified = cand;
      }
    }
  }

  // Last resort: aim at first legal ball
  if (!bestVerified) {
    const fallbackTarget = workingState.balls.find((b) => legalIds.includes(b.id) && !b.pocketed)
      || workingState.balls.find((b) => b.id > 0 && !b.pocketed);
    bestVerified = {
      angle: fallbackTarget ? Math.atan2(fallbackTarget.y - cue.y, fallbackTarget.x - cue.x) : 0,
      power: 0.55,
      spinX: 0,
      spinY: 0,
    };
  }

  // Apply realistic skill-based human imperfection
  const angleNoise = (rng() - 0.5) * 2 * cfg.angleJitterRad;
  const powerNoise = (rng() - 0.5) * 2 * cfg.powerJitter;

  return {
    angle: bestVerified.angle + angleNoise,
    power: Math.max(0.12, Math.min(1, bestVerified.power + powerNoise)),
    spinX: bestVerified.spinX || 0,
    spinY: bestVerified.spinY || 0,
    cuePlacement,
  };
}

export function describeGroup(group) {
  if (group === 'solids') return '全色球 (1-7)';
  if (group === 'stripes') return '花色球 (9-15)';
  if (group === 'eight') return '黑8球';
  return '未定花色';
}
