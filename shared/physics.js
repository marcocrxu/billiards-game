/**
 * Deterministic 240Hz billiards physics engine shared between server and client.
 *
 * Physics highlights:
 * - Solid-sphere rolling & sliding dynamics (I = 2/5 m R^2) producing authentic
 *   follow (topspin), draw (backspin), stun shots, and curved cut-shot paths.
 * - Z-axis sidespin (left/right English) affecting cushion rebounds and subtle swerve.
 * - Exact line-segment + rounded-endpoint cushion & pocket jaw collisions.
 * - Zero Math.random() calls inside simulation: bit-for-bit identical trajectories
 *   across Node.js server and all connected clients.
 */

import { TABLE, POCKETS, CUSHION_SEGMENTS, PHYSICS, GAME_MODES } from './constants.js';

const R = TABLE.BALL_RADIUS;
const DIAM = R * 2;
const DIAM_SQ = DIAM * DIAM;

/**
 * Create a single ball state object.
 */
export function createBall(id, x, y, pocketed = false) {
  return {
    id,
    x,
    y,
    vx: 0,
    vy: 0,
    // Rolling-equivalent velocity (natural roll when rvx === vx && rvy === vy)
    rvx: 0,
    rvy: 0,
    // Sidespin (English) around vertical Z axis in velocity-equivalent units
    sz: 0,
    pocketed,
  };
}

/**
 * Deep clone a ball array (stripping or keeping velocities cleanly).
 */
export function cloneBalls(balls) {
  return balls.map((b) => ({
    id: b.id,
    x: b.x,
    y: b.y,
    vx: b.vx,
    vy: b.vy,
    rvx: b.rvx,
    rvy: b.rvy,
    sz: b.sz,
    pocketed: b.pocketed,
  }));
}

/**
 * Serialize minimal authoritative ball positions (at rest or snapshot).
 */
export function serializeBalls(balls) {
  return balls.map((b) => ({
    id: b.id,
    x: Math.round(b.x * 1000) / 1000,
    y: Math.round(b.y * 1000) / 1000,
    pocketed: !!b.pocketed,
  }));
}

/**
 * Hydrate balls from serialized snapshot (stationary).
 */
export function hydrateBalls(serialized) {
  return serialized.map((b) => createBall(b.id, b.x, b.y, !!b.pocketed));
}

/**
 * Create initial rack for 8-ball, 9-ball, or practice mode.
 */
export function createRack(mode = GAME_MODES.EIGHT_BALL) {
  const balls = [];
  // Cue ball starts centered on the head string
  balls.push(createBall(0, TABLE.HEAD_STRING_X, TABLE.CENTER_Y, false));

  // Tiny deterministic spacing gap prevents initial overlap while keeping tight rack
  const gap = 0.25;
  const stepY = DIAM + gap;
  const stepX = Math.sqrt(3) * (R + gap * 0.5);
  const footX = TABLE.FOOT_SPOT_X;
  const footY = TABLE.FOOT_SPOT_Y;

  if (mode === GAME_MODES.NINE_BALL) {
    // Standard 9-ball diamond rack: 1 at apex, 9 in center
    const rows = [
      [1],
      [2, 3],
      [4, 9, 5],
      [6, 7],
      [8],
    ];
    for (let col = 0; col < rows.length; col++) {
      const row = rows[col];
      const x = footX + col * stepX;
      const startY = footY - ((row.length - 1) * stepY) / 2;
      for (let i = 0; i < row.length; i++) {
        balls.push(createBall(row[i], x, startY + i * stepY, false));
      }
    }
  } else {
    // Official 8-ball triangle rack:
    // - 8-ball in center (row index 2, position 1)
    // - One solid and one stripe in back corners (row index 4, positions 0 and 4)
    // - Alternating balanced distribution
    const rows = [
      [1],
      [9, 2],
      [3, 8, 10],
      [11, 4, 12, 5],
      [6, 13, 7, 14, 15],
    ];
    for (let col = 0; col < rows.length; col++) {
      const row = rows[col];
      const x = footX + col * stepX;
      const startY = footY - ((row.length - 1) * stepY) / 2;
      for (let i = 0; i < row.length; i++) {
        balls.push(createBall(row[i], x, startY + i * stepY, false));
      }
    }
  }

  // Sort by ball id so array indices match ball ids in 8-ball / practice
  balls.sort((a, b) => a.id - b.id);
  return balls;
}

/**
 * Clamp and validate a shot parameter payload.
 */
export function sanitizeShotParams(params = {}) {
  const angle = Number.isFinite(params.angle) ? params.angle : 0;
  const power = Number.isFinite(params.power)
    ? Math.max(0.03, Math.min(1, params.power))
    : 0.5;
  const powerBoost = Number.isFinite(params.powerBoost)
    ? Math.max(PHYSICS.MIN_POWER_BOOST, Math.min(PHYSICS.MAX_POWER_BOOST, params.powerBoost))
    : 1.0;
  let spinX = Number.isFinite(params.spinX) ? params.spinX : 0;
  let spinY = Number.isFinite(params.spinY) ? params.spinY : 0;
  // Constrain tip offset inside legal miscue circle (radius 0.85)
  const spinMag = Math.hypot(spinX, spinY);
  const maxSpin = 0.85;
  if (spinMag > maxSpin) {
    spinX = (spinX / spinMag) * maxSpin;
    spinY = (spinY / spinMag) * maxSpin;
  }
  return {
    angle: Math.round(angle * 1e6) / 1e6,
    power: Math.round(power * 1e5) / 1e5,
    powerBoost: Math.round(powerBoost * 1e3) / 1e3,
    spinX: Math.round(spinX * 1e4) / 1e4,
    spinY: Math.round(spinY * 1e4) / 1e4,
  };
}

/**
 * Apply cue strike impulse to the cue ball.
 */
export function applyShot(balls, rawParams) {
  const { angle, power, powerBoost, spinX, spinY } = sanitizeShotParams(rawParams);
  const cue = balls.find((b) => b.id === 0);
  if (!cue || cue.pocketed) return false;

  // Non-linear power curve feels much more controllable for soft touch shots
  // while still unleashing huge break velocity at 100% power.
  const curved = 0.18 * power + 0.82 * power * power;
  const baseSpeed = PHYSICS.MIN_SHOT_SPEED + curved * (PHYSICS.MAX_SHOT_SPEED - PHYSICS.MIN_SHOT_SPEED);
  const speed = baseSpeed * powerBoost;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);

  cue.vx = cos * speed;
  cue.vy = sin * speed;

  // Solid sphere strike: R*omega = (5*h / 2*R) * v0
  // spinY in [-0.85, 0.85] -> rollFactor in [-1.55, +1.55]
  // At center hit (spinY = 0), rollFactor = 0 -> pure slide (stun shot on short hits,
  // transitions naturally to rolling over distance!).
  const rollFactor = spinY * 1.82;
  cue.rvx = cos * speed * rollFactor;
  cue.rvy = sin * speed * rollFactor;

  // Sidespin (English): +spinX = right English, -spinX = left English
  cue.sz = spinX * speed * 0.72;
  return true;
}

/**
 * Check whether any unpocketed ball is still moving or spinning.
 */
export function areBallsMoving(balls) {
  for (let i = 0; i < balls.length; i++) {
    const b = balls[i];
    if (b.pocketed) continue;
    if (
      b.vx !== 0 ||
      b.vy !== 0 ||
      Math.abs(b.rvx) > 0.01 ||
      Math.abs(b.rvy) > 0.01 ||
      Math.abs(b.sz) > 0.01
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Find closest point on a cushion segment to point (px, py).
 */
function closestPointOnSegment(px, py, seg) {
  const tRaw = ((px - seg.x1) * seg.dx + (py - seg.y1) * seg.dy) / seg.lenSq;
  const t = tRaw < 0 ? 0 : tRaw > 1 ? 1 : tRaw;
  return {
    cx: seg.x1 + t * seg.dx,
    cy: seg.y1 + t * seg.dy,
    t,
  };
}

/**
 * Advance physics by a single fixed timestep dt.
 * Appends any collision/pocket events to `events` array.
 */
export function stepPhysics(balls, dt = PHYSICS.FIXED_DT, events = null, simTime = 0) {
  const n = balls.length;

  // 1. Integrate positions & cloth sliding/rolling friction
  for (let i = 0; i < n; i++) {
    const b = balls[i];
    if (b.pocketed) continue;

    // Position update
    b.x += b.vx * dt;
    b.y += b.vy * dt;

    const speed = Math.hypot(b.vx, b.vy);
    const slipX = b.vx - b.rvx;
    const slipY = b.vy - b.rvy;
    const slipMag = Math.hypot(slipX, slipY);

    if (slipMag > 1.5) {
      // Sliding friction regime (solid sphere: I = 2/5 m R^2)
      const invSlip = 1 / slipMag;
      const sxHat = slipX * invSlip;
      const syHat = slipY * invSlip;

      const dv = PHYSICS.SLIDE_DECEL * dt;
      const dr = dv * 2.5; // 5/2 factor from solid sphere moment of inertia
      const totalReduction = dv + dr;

      if (totalReduction >= slipMag) {
        // Transitions cleanly into pure rolling during this step
        const ratio = dv / totalReduction;
        const vCommonX = b.vx - slipX * ratio;
        const vCommonY = b.vy - slipY * ratio;
        b.vx = vCommonX;
        b.vy = vCommonY;
        b.rvx = vCommonX;
        b.rvy = vCommonY;
      } else {
        b.vx -= sxHat * dv;
        b.vy -= syHat * dv;
        b.rvx += sxHat * dr;
        b.rvy += syHat * dr;
      }

      // Subtle swerve perpendicular to travel when heavy sidespin is active during slide
      if (Math.abs(b.sz) > 5 && speed > 10) {
        const perpX = -b.vy / speed;
        const perpY = b.vx / speed;
        const swerveAcc = b.sz * PHYSICS.SWERVE_FACTOR * dt;
        b.vx += perpX * swerveAcc;
        b.vy += perpY * swerveAcc;
      }
    } else if (speed > 0) {
      // Pure rolling regime
      const decel = PHYSICS.ROLL_DECEL * dt;
      if (speed <= decel) {
        b.vx = 0;
        b.vy = 0;
        b.rvx = 0;
        b.rvy = 0;
      } else {
        const scale = (speed - decel) / speed;
        b.vx *= scale;
        b.vy *= scale;
        b.rvx = b.vx;
        b.rvy = b.vy;
      }
    }

    // Decay sidespin
    if (b.sz !== 0) {
      const decay = Math.exp(-PHYSICS.SPIN_Z_DECAY * dt);
      b.sz *= decay;
      if (Math.abs(b.sz) < 1.5) b.sz = 0;
    }

    // Stop threshold (when both linear speed and rolling spin are negligible)
    const curSpeed = Math.hypot(b.vx, b.vy);
    const curRoll = Math.hypot(b.rvx, b.rvy);
    if (curSpeed < PHYSICS.STOP_SPEED && curRoll < PHYSICS.STOP_SPIN) {
      b.vx = 0;
      b.vy = 0;
      b.rvx = 0;
      b.rvy = 0;
      if (Math.abs(b.sz) < 12) b.sz = 0;
    }
  }

  // 2. Check pocket captures (before cushion clamping so balls inside pocket mouths fall smoothly)
  for (let i = 0; i < n; i++) {
    const b = balls[i];
    if (b.pocketed) continue;

    for (let p = 0; p < POCKETS.length; p++) {
      const pocket = POCKETS[p];
      const dx = b.x - pocket.x;
      const dy = b.y - pocket.y;
      const distSq = dx * dx + dy * dy;

      // Slight lip gravity pull when ball center overhangs the slate shelf near pocket edge
      const lipRadius = pocket.radius + R * 0.42;
      if (distSq < pocket.radius * pocket.radius) {
        b.pocketed = true;
        b.vx = 0;
        b.vy = 0;
        b.rvx = 0;
        b.rvy = 0;
        b.sz = 0;
        b.x = pocket.x;
        b.y = pocket.y;
        if (events) {
          events.push({
            type: 'pocket',
            ballId: b.id,
            pocketId: pocket.id,
            x: pocket.x,
            y: pocket.y,
            t: simTime,
          });
        }
        break;
      } else if (distSq < lipRadius * lipRadius && distSq > 1e-6) {
        const dist = Math.sqrt(distSq);
        const pull = (1 - (dist - pocket.radius) / (lipRadius - pocket.radius)) * 220 * dt;
        b.vx -= (dx / dist) * pull;
        b.vy -= (dy / dist) * pull;
      }
    }
  }

  // 3. Iterative ball-ball and ball-cushion collision resolution
  for (let iter = 0; iter < PHYSICS.COLLISION_ITERS; iter++) {
    // 3a. Ball-Ball collisions
    for (let i = 0; i < n; i++) {
      const a = balls[i];
      if (a.pocketed) continue;
      for (let j = i + 1; j < n; j++) {
        const b = balls[j];
        if (b.pocketed) continue;

        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const distSq = dx * dx + dy * dy;

        if (distSq < DIAM_SQ && distSq > 1e-10) {
          const dist = Math.sqrt(distSq);
          const nx = dx / dist;
          const ny = dy / dist;

          // Positional separation
          const overlap = (DIAM - dist) * 0.502;
          a.x -= nx * overlap;
          a.y -= ny * overlap;
          b.x += nx * overlap;
          b.y += ny * overlap;

          // Relative velocity along collision normal
          const rvxRel = a.vx - b.vx;
          const rvyRel = a.vy - b.vy;
          const velAlongNormal = rvxRel * nx + rvyRel * ny;

          if (velAlongNormal > 0) {
            const e = PHYSICS.BALL_RESTITUTION;
            const impulse = ((1 + e) * 0.5) * velAlongNormal;

            a.vx -= impulse * nx;
            a.vy -= impulse * ny;
            b.vx += impulse * nx;
            b.vy += impulse * ny;

            // Subtle collision-induced throw (gear effect) from sidespin & tangential slip
            const tx = -ny;
            const ty = nx;
            const tangVel = (a.vx - b.vx) * tx + (a.vy - b.vy) * ty;
            const spinTransfer = (a.sz - b.sz) * 0.015;
            const throwImpulse = Math.max(-impulse * 0.04, Math.min(impulse * 0.04, tangVel * 0.025 + spinTransfer));
            b.vx += tx * throwImpulse;
            b.vy += ty * throwImpulse;
            a.vx -= tx * throwImpulse * 0.5;
            a.vy -= ty * throwImpulse * 0.5;

            // Partial spin damping on impact while preserving follow/draw rolling momentum!
            a.rvx *= 0.96;
            a.rvy *= 0.96;
            b.rvx *= 0.85;
            b.rvy *= 0.85;
            a.sz *= 0.82;
            b.sz -= a.sz * 0.12;

            if (events && velAlongNormal > 6) {
              events.push({
                type: 'ball',
                a: a.id,
                b: b.id,
                impact: velAlongNormal,
                x: (a.x + b.x) * 0.5,
                y: (a.y + b.y) * 0.5,
                t: simTime,
              });
            }
          }
        }
      }
    }

    // 3b. Ball-Cushion & Pocket Jaw collisions
    for (let i = 0; i < n; i++) {
      const b = balls[i];
      if (b.pocketed) continue;

      for (let s = 0; s < CUSHION_SEGMENTS.length; s++) {
        const seg = CUSHION_SEGMENTS[s];
        const { cx, cy } = closestPointOnSegment(b.x, b.y, seg);
        const dx = b.x - cx;
        const dy = b.y - cy;
        const distSq = dx * dx + dy * dy;

        if (distSq < R * R && distSq > 1e-10) {
          const dist = Math.sqrt(distSq);
          const nx = dx / dist;
          const ny = dy / dist;

          // Push ball out of cushion
          const pen = R - dist + 0.01;
          b.x += nx * pen;
          b.y += ny * pen;

          const vn = b.vx * nx + b.vy * ny;
          if (vn < 0) {
            // Tangent direction consistent with right-hand English:
            // Imagine facing into the rail along (-nx, -ny):
            // right side of cue ball (+sz) pushes ball toward right-hand tangent (-ny, +nx)
            // Wait: let's verify!
            // If ball moves UP (vx=0, vy=-100) into TOP rail (y=0):
            //   Inward normal n = (0, +1).
            //   Right English (+sz): ball spins counter-clockwise viewed from top?
            //   Let's check! When you hit the RIGHT side of the cue ball, cue pushes right side forward ->
            //   ball spins COUNTER-CLOCKWISE from above!
            //   So the FRONT face of the ball moves LEFT -> pushing against the top rail pushes the ball RIGHT (+x)!
            //   Let's check tangent t = (ny, -nx) = (+1, 0) -> +x!
            //   Let's check bottom rail (y=500, n=(0,-1), moving DOWN):
            //   Front face hits bottom rail spinning CCW -> front face moves RIGHT -> pushes ball LEFT (-x).
            //   Tangent t = (ny, -nx) = (-1, 0) -> -x!
            //   Left rail (x=0, n=(+1,0), moving LEFT):
            //   Front face spins CCW -> front face moves DOWN (+y) -> pushes ball UP (-y).
            //   Tangent t = (ny, -nx) = (0, -1) -> -y!
            //   Right rail (x=1000, n=(-1,0), moving RIGHT):
            //   Front face spins CCW -> front face moves UP (-y) -> pushes ball DOWN (+y).
            //   Tangent t = (ny, -nx) = (0, +1) -> +y!
            //   YES! t = (ny, -nx) is ALWAYS the exact right-English rebound direction!
            const tx = ny;
            const ty = -nx;

            const e = seg.isMain ? PHYSICS.RAIL_RESTITUTION : PHYSICS.RAIL_RESTITUTION * 0.88;
            const impact = -vn;
            b.vx -= (1 + e) * vn * nx;
            b.vy -= (1 + e) * vn * ny;

            // Apply sidespin English effect along cushion tangent
            if (Math.abs(b.sz) > 2) {
              const englishImpulse = b.sz * PHYSICS.RAIL_ENGLISH_FACTOR * Math.min(1, impact / 220 + 0.35);
              b.vx += tx * englishImpulse;
              b.vy += ty * englishImpulse;
              b.sz *= 0.45;
            }

            // Slight tangential cushion grip turns rolling spin toward new direction
            const vt = b.vx * tx + b.vy * ty;
            b.rvx = b.rvx * 0.6 + b.vx * 0.4;
            b.rvy = b.rvy * 0.6 + b.vy * 0.4;
            // Cushion slightly induces sidespin from steep cut angle
            b.sz -= vt * 0.05;

            if (events && impact > 8) {
              events.push({
                type: 'rail',
                ballId: b.id,
                impact,
                isMain: seg.isMain,
                x: cx,
                y: cy,
                t: simTime,
              });
            }
          }
        }
      }

      // Hard outer safety clamp (guarantees zero escape even in pathological cases)
      const margin = 40;
      if (b.x < -margin || b.x > TABLE.WIDTH + margin || b.y < -margin || b.y > TABLE.HEIGHT + margin) {
        // Snap into nearest pocket if it somehow got deep into a pocket well
        let nearest = POCKETS[0];
        let bestD = Infinity;
        for (const p of POCKETS) {
          const d = Math.hypot(b.x - p.x, b.y - p.y);
          if (d < bestD) {
            bestD = d;
            nearest = p;
          }
        }
        b.pocketed = true;
        b.x = nearest.x;
        b.y = nearest.y;
        b.vx = b.vy = b.rvx = b.rvy = b.sz = 0;
        if (events) {
          events.push({
            type: 'pocket',
            ballId: b.id,
            pocketId: nearest.id,
            x: nearest.x,
            y: nearest.y,
            t: simTime,
          });
        }
      }
    }
  }
}

/**
 * Run an entire shot deterministically to complete rest.
 * Used authoritatively by the server (and by AI evaluation / tests).
 */
export function simulateShot(initialBalls, rawParams, recordEvents = true) {
  const balls = cloneBalls(initialBalls);
  const sanitized = sanitizeShotParams(rawParams);
  const events = recordEvents ? [] : null;

  if (!applyShot(balls, sanitized)) {
    return {
      balls,
      events: [],
      ticks: 0,
      durationSec: 0,
      params: sanitized,
    };
  }

  let ticks = 0;
  const dt = PHYSICS.FIXED_DT;
  while (ticks < PHYSICS.MAX_SUBSTEPS_PER_SHOT) {
    ticks++;
    stepPhysics(balls, dt, events, ticks * dt);
    if (!areBallsMoving(balls)) break;
  }

  // Zero out any residual sub-threshold velocities cleanly
  for (const b of balls) {
    b.vx = 0;
    b.vy = 0;
    b.rvx = 0;
    b.rvy = 0;
    b.sz = 0;
  }

  return {
    balls,
    events: events || [],
    ticks,
    durationSec: ticks * dt,
    params: sanitized,
  };
}

/**
 * Check if a candidate cue ball placement (x, y) is legal.
 */
export function isValidCuePlacement(balls, x, y, kitchenOnly = false) {
  const minX = R + 2;
  const maxX = kitchenOnly ? TABLE.HEAD_STRING_X : TABLE.WIDTH - R - 2;
  const minY = R + 2;
  const maxY = TABLE.HEIGHT - R - 2;

  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  if (x < minX || x > maxX || y < minY || y > maxY) return false;

  // Avoid placing right inside a pocket mouth
  for (const p of POCKETS) {
    if (Math.hypot(x - p.x, y - p.y) < p.radius + R * 0.9) return false;
  }

  // Must not overlap any unpocketed object ball
  const minSep = DIAM + 1.2;
  for (const b of balls) {
    if (b.id === 0 || b.pocketed) continue;
    if (Math.hypot(x - b.x, y - b.y) < minSep) return false;
  }
  return true;
}

/**
 * Find the nearest valid placement for the cue ball (or re-spotted ball).
 */
export function findNearestValidSpot(balls, targetX, targetY, kitchenOnly = false, ignoreBallId = 0) {
  const minX = R + 2;
  const maxX = kitchenOnly ? TABLE.HEAD_STRING_X : TABLE.WIDTH - R - 2;
  const minY = R + 2;
  const maxY = TABLE.HEIGHT - R - 2;

  const clampX = Math.max(minX, Math.min(maxX, targetX));
  const clampY = Math.max(minY, Math.min(maxY, targetY));

  const isFree = (x, y) => {
    if (x < minX || x > maxX || y < minY || y > maxY) return false;
    for (const p of POCKETS) {
      if (Math.hypot(x - p.x, y - p.y) < p.radius + R * 0.9) return false;
    }
    const minSep = DIAM + 1.5;
    for (const b of balls) {
      if (b.id === ignoreBallId || b.pocketed) continue;
      if (Math.hypot(x - b.x, y - b.y) < minSep) return false;
    }
    return true;
  };

  if (isFree(clampX, clampY)) return { x: clampX, y: clampY };

  // Spiral search around target point
  for (let radius = 6; radius <= 400; radius += 6) {
    const steps = Math.max(12, Math.floor((2 * Math.PI * radius) / 8));
    for (let k = 0; k < steps; k++) {
      const a = (k / steps) * Math.PI * 2;
      const x = clampX + Math.cos(a) * radius;
      const y = clampY + Math.sin(a) * radius;
      if (isFree(x, y)) return { x, y };
    }
  }
  return { x: TABLE.HEAD_STRING_X, y: TABLE.CENTER_Y };
}

/**
 * Re-spot a specific ball (e.g., 8-ball or 9-ball) on or behind the foot spot along the long string.
 */
export function respotBall(balls, ballId) {
  const ball = balls.find((b) => b.id === ballId);
  if (!ball) return;

  // Try foot spot first, then step right toward foot rail along center line
  const minSep = DIAM + 1.5;
  const isClear = (x, y) => {
    if (x < R + 2 || x > TABLE.WIDTH - R - 2 || y < R + 2 || y > TABLE.HEIGHT - R - 2) return false;
    for (const b of balls) {
      if (b.id === ballId || b.pocketed) continue;
      if (Math.hypot(x - b.x, y - b.y) < minSep) return false;
    }
    return true;
  };

  for (let x = TABLE.FOOT_SPOT_X; x <= TABLE.WIDTH - R - 4; x += 2) {
    if (isClear(x, TABLE.FOOT_SPOT_Y)) {
      ball.pocketed = false;
      ball.x = x;
      ball.y = TABLE.FOOT_SPOT_Y;
      ball.vx = ball.vy = ball.rvx = ball.rvy = ball.sz = 0;
      return;
    }
  }
  const spot = findNearestValidSpot(balls, TABLE.FOOT_SPOT_X, TABLE.FOOT_SPOT_Y, false, ballId);
  ball.pocketed = false;
  ball.x = spot.x;
  ball.y = spot.y;
  ball.vx = ball.vy = ball.rvx = ball.rvy = ball.sz = 0;
}

/**
 * Cast an aiming ray from the cue ball along `angle` to find first ball or cushion hit.
 * Returns exact ghost-ball center, hit object ball (if any), and ideal deflection lines.
 */
export function computeAimPreview(balls, angle) {
  const cue = balls.find((b) => b.id === 0);
  if (!cue || cue.pocketed) return null;

  const dx = Math.cos(angle);
  const dy = Math.sin(angle);

  let bestT = 1600;
  let hitBall = null;

  // 1. Check ray vs inflated balls (radius 2*R)
  for (const b of balls) {
    if (b.id === 0 || b.pocketed) continue;
    const fx = cue.x - b.x;
    const fy = cue.y - b.y;
    const proj = -(fx * dx + fy * dy);
    if (proj <= 0) continue;
    const perpSq = fx * fx + fy * fy - proj * proj;
    if (perpSq >= DIAM_SQ) continue;
    const thc = Math.sqrt(DIAM_SQ - perpSq);
    const t = proj - thc;
    if (t > 0 && t < bestT) {
      bestT = t;
      hitBall = b;
    }
  }

  // 2. Check ray vs cushion walls (approximate inner playfield rectangle inset by R)
  const minX = R;
  const maxX = TABLE.WIDTH - R;
  const minY = R;
  const maxY = TABLE.HEIGHT - R;
  let wallNormal = null;

  if (dx < -1e-6) {
    const t = (minX - cue.x) / dx;
    if (t > 0 && t < bestT) { bestT = t; hitBall = null; wallNormal = { x: 1, y: 0 }; }
  } else if (dx > 1e-6) {
    const t = (maxX - cue.x) / dx;
    if (t > 0 && t < bestT) { bestT = t; hitBall = null; wallNormal = { x: -1, y: 0 }; }
  }
  if (dy < -1e-6) {
    const t = (minY - cue.y) / dy;
    if (t > 0 && t < bestT) { bestT = t; hitBall = null; wallNormal = { x: 0, y: 1 }; }
  } else if (dy > 1e-6) {
    const t = (maxY - cue.y) / dy;
    if (t > 0 && t < bestT) { bestT = t; hitBall = null; wallNormal = { x: 0, y: -1 }; }
  }

  const ghostX = cue.x + dx * bestT;
  const ghostY = cue.y + dy * bestT;

  const result = {
    startX: cue.x,
    startY: cue.y,
    ghostX,
    ghostY,
    hitBallId: hitBall ? hitBall.id : null,
    targetLine: null,
    deflectLine: null,
  };

  if (hitBall) {
    // Line of centers gives object ball travel direction
    const nx = hitBall.x - ghostX;
    const ny = hitBall.y - ghostY;
    const nLen = Math.hypot(nx, ny) || 1;
    const ux = nx / nLen;
    const uy = ny / nLen;
    const align = Math.max(0, dx * ux + dy * uy);

    const targetLen = 34 + align * 34;
    result.targetLine = {
      x1: hitBall.x,
      y1: hitBall.y,
      x2: hitBall.x + ux * targetLen,
      y2: hitBall.y + uy * targetLen,
    };

    // Cue ball 90-degree tangent deflection direction (shortened skill-based guide)
    const tx = dx - align * ux;
    const ty = dy - align * uy;
    const tLen = Math.hypot(tx, ty);
    if (tLen > 0.04) {
      const dLen = 24 + Math.min(1, tLen) * 28;
      result.deflectLine = {
        x1: ghostX,
        y1: ghostY,
        x2: ghostX + (tx / tLen) * dLen,
        y2: ghostY + (ty / tLen) * dLen,
      };
    }
  } else if (wallNormal) {
    // Short cushion reflection preview line
    const dot = dx * wallNormal.x + dy * wallNormal.y;
    const rx = dx - 2 * dot * wallNormal.x;
    const ry = dy - 2 * dot * wallNormal.y;
    result.deflectLine = {
      x1: ghostX,
      y1: ghostY,
      x2: ghostX + rx * 42,
      y2: ghostY + ry * 42,
    };
  }

  return result;
}
