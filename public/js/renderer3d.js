/**
 * True 3D Perspective Billiards Renderer (Zero external dependencies, CSP-safe Canvas 2D).
 *
 * Features:
 * - Authentic low-angle first-person shooter camera crouched behind the cue ball looking
 *   down the cue shaft, plus smooth camera elevation (pitch) & elevated 3D overview toggle.
 * - Cinematic broadcast camera swoop during shots so every collision, draw/follow curve,
 *   and pocket drop stays clearly visible.
 * - Exact 3D Sutherland-Hodgman near-plane clipping (zero visual explosion near rails).
 * - 3D extruded walnut rails, brass corner plates, diamond sights, inner cushion noses,
 *   and recessed pocket drop wells supporting all 3 felt themes.
 * - True 3D camera-space spherical rendering of every ball's 3x3 rotation matrix
 *   (stripes, numbers, and Pro Cup cue ball red spin dots roll accurately in 3D!).
 * - Tapered 3D cue stick pointing at the exact (spinX, spinY) strike offset on the cue ball
 *   with smooth pullback and forward follow-through thrust animation!
 */

import { TABLE, POCKETS, BALL_DEFS } from '../shared/constants.js';
import { computeAimPreview, isValidCuePlacement } from '../shared/physics.js';
import { FELT_THEMES } from './renderer.js';

const R = TABLE.BALL_RADIUS;
const RAIL_W = 54;
const CUSHION_W = 19;
const RAIL_H = 26;
const CUSHION_H = 19.5;
const CABINET_DEPTH = 42;
const NEAR_Z = 10;

// --- Minimal 3D vector & clipping utilities ---
function vSub(a, b) { return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }; }
function vDot(a, b) { return a.x * b.x + a.y * b.y + a.z * b.z; }
function vCross(a, b) {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}
function vNorm(v) {
  const l = Math.hypot(v.x, v.y, v.z) || 1;
  return { x: v.x / l, y: v.y / l, z: v.z / l };
}

function lerpAngle(current, target, t) {
  let diff = target - current;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;
  return current + diff * t;
}

/**
 * Exact orthographic spherical cap projection on a 2D clipped ball circle (camera space).
 */
function drawSphericalCap(ctx, ux, uy, uz, cosAlpha, r, fillStyle) {
  const sinAlpha = Math.sqrt(Math.max(0, 1 - cosAlpha * cosAlpha));
  const h = Math.hypot(ux, uy);

  ctx.fillStyle = fillStyle;
  ctx.beginPath();

  if (h < 1e-4) {
    if (uz <= 0) return;
    ctx.arc(0, 0, sinAlpha * r, 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  const e1x = -uy / h;
  const e1y = ux / h;
  const e2x = (-ux * uz) / h;
  const e2y = (-uy * uz) / h;

  const k = -(cosAlpha * uz) / (sinAlpha * h);
  if (k >= 1) return;

  if (k <= -1) {
    const steps = 20;
    for (let i = 0; i <= steps; i++) {
      const phi = (i / steps) * Math.PI * 2;
      const cp = Math.cos(phi);
      const sp = Math.sin(phi);
      const px = (cosAlpha * ux + sinAlpha * (cp * e1x + sp * e2x)) * r;
      const py = (cosAlpha * uy + sinAlpha * (cp * e1y + sp * e2y)) * r;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.fill();
    return;
  }

  const phi0 = Math.asin(k);
  const phi1 = Math.PI - phi0;
  const steps = 16;
  let startX = 0, startY = 0, endX = 0, endY = 0;

  for (let i = 0; i <= steps; i++) {
    const phi = phi0 + (i / steps) * (phi1 - phi0);
    const cp = Math.cos(phi);
    const sp = Math.sin(phi);
    const px = (cosAlpha * ux + sinAlpha * (cp * e1x + sp * e2x)) * r;
    const py = (cosAlpha * uy + sinAlpha * (cp * e1y + sp * e2y)) * r;
    if (i === 0) { startX = px; startY = py; ctx.moveTo(px, py); }
    else ctx.lineTo(px, py);
    if (i === steps) { endX = px; endY = py; }
  }

  const aEnd = Math.atan2(endY, endX);
  const aStart = Math.atan2(startY, startX);
  const aPole = Math.atan2(uy, ux);
  const norm = (a) => ((a % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
  const anticlockwise = norm(aPole - aEnd) > norm(aStart - aEnd);

  ctx.arc(0, 0, r + 0.5, aEnd, aStart, anticlockwise);
  ctx.closePath();
  ctx.fill();
}

export class TableRenderer3D {
  constructor(canvas, sharedRenderer2D) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    // Share ball 3D rotation matrices, particles, drop animations, and felt theme seamlessly with 2D!
    this.r2d = sharedRenderer2D;

    this.dpr = window.devicePixelRatio || 1;
    this.cssW = 900;
    this.cssH = 540;
    this.cx = 450;
    this.cy = 270;
    this.focal = 780;

    // Camera state (smoothly interpolated every frame)
    this.eye = { x: -40, y: 250, z: 135 };
    this.target = { x: 460, y: 250, z: 12 };
    this.camRight = { x: 0, y: 1, z: 0 };
    this.camUp = { x: 0, y: 0, z: 1 };
    this.camFwd = { x: 1, y: 0, z: 0 };

    // Shooter pitch angle in radians (adjustable by vertical drag! 0.20 rad = low pro chin, 0.90 = standing high)
    this.shooterPitch = 0.29;
    this.overviewMode = false; // Toggleable elevated 3D table overview
    this._camAngle = 0;
    this._camInitialized = false;

    // Last shot parameters kept briefly during strike animation
    this._strikeAngle = 0;
    this._strikeSpinX = 0;
    this._strikeSpinY = 0;
    this._strikeCueStart = { x: 250, y: 250 };
  }

  toggleOverview() {
    this.overviewMode = !this.overviewMode;
    return this.overviewMode;
  }

  setOverview(val) {
    this.overviewMode = !!val;
  }

  adjustPitch(deltaRad) {
    this.shooterPitch = Math.max(0.16, Math.min(0.95, this.shooterPitch + deltaRad));
  }

  notifyStrike(cueBall, params) {
    this._strikeAngle = params.angle;
    this._strikeSpinX = params.spinX || 0;
    this._strikeSpinY = params.spinY || 0;
    if (cueBall) {
      this._strikeCueStart = { x: cueBall.x, y: cueBall.y };
    }
  }

  resize() {
    const parent = this.canvas.parentElement;
    if (!parent) return;
    const rect = parent.getBoundingClientRect();
    this.cssW = Math.max(240, Math.floor(rect.width));
    this.cssH = Math.max(200, Math.floor(rect.height));
    this.dpr = Math.min(2.5, window.devicePixelRatio || 1);

    if (
      this.canvas.width !== Math.round(this.cssW * this.dpr) ||
      this.canvas.height !== Math.round(this.cssH * this.dpr)
    ) {
      this.canvas.width = Math.round(this.cssW * this.dpr);
      this.canvas.height = Math.round(this.cssH * this.dpr);
      this.canvas.style.width = `${this.cssW}px`;
      this.canvas.style.height = `${this.cssH}px`;
    }

    this.cx = this.cssW * 0.5;
    this.cy = this.cssH * 0.52;
    // Natural ~50° vertical / ~68° horizontal focal length scaled cleanly for desktop & portrait mobile
    const baseDim = Math.min(this.cssW * 0.92, this.cssH * 1.38);
    this.focal = Math.max(360, baseDim * 1.12);
  }

  /**
   * Transform world point (x, y, z) into camera space (rx, ry, rz) where rz > 0 is in front of eye.
   */
  _worldToCam(p) {
    const d = vSub(p, this.eye);
    return {
      x: vDot(d, this.camRight),
      y: vDot(d, this.camUp),
      z: vDot(d, this.camFwd),
    };
  }

  /**
   * Project camera-space point (with z > 0) to 2D canvas CSS coordinates.
   */
  _camToScreen(c) {
    const inv = this.focal / c.z;
    return {
      x: this.cx + c.x * inv,
      y: this.cy - c.y * inv,
      z: c.z,
    };
  }

  /**
   * Project world point directly (returns null if behind near plane).
   */
  projectPoint(p) {
    const c = this._worldToCam(p);
    if (c.z < NEAR_Z) return null;
    return this._camToScreen(c);
  }

  /**
   * Sutherland-Hodgman polygon clip against near plane z = NEAR_Z in camera space.
   */
  _clipCamPoly(camPts) {
    const out = [];
    const n = camPts.length;
    if (n === 0) return out;
    for (let i = 0; i < n; i++) {
      const a = camPts[i];
      const b = camPts[(i + 1) % n];
      const aIn = a.z >= NEAR_Z;
      const bIn = b.z >= NEAR_Z;
      if (aIn && bIn) {
        out.push(b);
      } else if (aIn && !bIn) {
        const t = (NEAR_Z - a.z) / (b.z - a.z);
        out.push({
          x: a.x + (b.x - a.x) * t,
          y: a.y + (b.y - a.y) * t,
          z: NEAR_Z,
        });
      } else if (!aIn && bIn) {
        const t = (NEAR_Z - a.z) / (b.z - a.z);
        out.push({
          x: a.x + (b.x - a.x) * t,
          y: a.y + (b.y - a.y) * t,
          z: NEAR_Z,
        });
        out.push(b);
      }
    }
    return out;
  }

  /**
   * Draw a near-plane-clipped 3D polygon with fill and/or stroke.
   */
  _drawPoly3D(ctx, pts3D, fillStyle, strokeStyle = null, lineWidth = 1) {
    const camPts = pts3D.map((p) => this._worldToCam(p));
    const clipped = this._clipCamPoly(camPts);
    if (clipped.length < 3) return;

    ctx.beginPath();
    for (let i = 0; i < clipped.length; i++) {
      const sp = this._camToScreen(clipped[i]);
      if (i === 0) ctx.moveTo(sp.x, sp.y);
      else ctx.lineTo(sp.x, sp.y);
    }
    ctx.closePath();
    if (fillStyle) {
      ctx.fillStyle = fillStyle;
      ctx.fill();
    }
    if (strokeStyle) {
      ctx.strokeStyle = strokeStyle;
      ctx.lineWidth = lineWidth;
      ctx.stroke();
    }
  }

  /**
   * Draw a near-plane-clipped 3D line segment.
   */
  _drawLine3D(ctx, p1, p2, strokeStyle, lineWidth = 2, dash = null) {
    let c1 = this._worldToCam(p1);
    let c2 = this._worldToCam(p2);
    if (c1.z < NEAR_Z && c2.z < NEAR_Z) return;
    if (c1.z < NEAR_Z) {
      const t = (NEAR_Z - c1.z) / (c2.z - c1.z);
      c1 = { x: c1.x + (c2.x - c1.x) * t, y: c1.y + (c2.y - c1.y) * t, z: NEAR_Z };
    } else if (c2.z < NEAR_Z) {
      const t = (NEAR_Z - c2.z) / (c1.z - c2.z);
      c2 = { x: c2.x + (c1.x - c2.x) * t, y: c2.y + (c1.y - c2.y) * t, z: NEAR_Z };
    }
    const s1 = this._camToScreen(c1);
    const s2 = this._camToScreen(c2);
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(s1.x, s1.y);
    ctx.lineTo(s2.x, s2.y);
    ctx.strokeStyle = strokeStyle;
    ctx.lineWidth = lineWidth;
    if (dash) ctx.setLineDash(dash);
    ctx.stroke();
    ctx.restore();
  }

  /**
   * Unproject screen pointer coordinates onto the horizontal table plane z = R (for 3D Ball-in-Hand & ball picking).
   */
  screenToPlayfield(clientX, clientY, planeZ = R) {
    const rect = this.canvas.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    const nx = (sx - this.cx) / this.focal;
    const ny = -(sy - this.cy) / this.focal;

    const dir = vNorm({
      x: this.camFwd.x + nx * this.camRight.x + ny * this.camUp.x,
      y: this.camFwd.y + nx * this.camRight.y + ny * this.camUp.y,
      z: this.camFwd.z + nx * this.camRight.z + ny * this.camUp.z,
    });

    if (Math.abs(dir.z) < 1e-4) {
      return { x: TABLE.CENTER_X, y: TABLE.CENTER_Y };
    }
    const t = (planeZ - this.eye.z) / dir.z;
    if (t <= 0) {
      return { x: TABLE.CENTER_X, y: TABLE.CENTER_Y };
    }
    return {
      x: this.eye.x + dir.x * t,
      y: this.eye.y + dir.y * t,
    };
  }

  /**
   * Find if screen point (clientX, clientY) hits any visible object ball in 3D (for tap-to-aim!).
   */
  pickBallAtScreen(balls, clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;

    let bestBall = null;
    let bestZ = Infinity;

    for (const b of balls) {
      if (b.pocketed || b.id === 0) continue;
      const c = this._worldToCam({ x: b.x, y: b.y, z: R });
      if (c.z < NEAR_Z) continue;
      const sp = this._camToScreen(c);
      const sr = (R / c.z) * this.focal;
      const hitRadius = Math.max(20, sr * 1.45);
      if (Math.hypot(sx - sp.x, sy - sp.y) <= hitRadius && c.z < bestZ) {
        bestZ = c.z;
        bestBall = b;
      }
    }
    return bestBall;
  }

  _updateCamera(scene, dt) {
    const { balls, aim, canControl, isPlacingBall, remoteAim, simulating } = scene;
    const cue = balls.find((b) => b.id === 0);

    // Determine desired eye & target based on game phase
    let wantEye;
    let wantTarget;
    let instantAngle = false;

    const isPortraitPhone = this.cssH > this.cssW * 1.05;

    if (isPlacingBall && canControl) {
      // Elevated angled overview for effortless 3D Ball-in-Hand placement
      wantTarget = { x: TABLE.CENTER_X, y: TABLE.CENTER_Y, z: 0 };
      wantEye = isPortraitPhone
        ? { x: TABLE.CENTER_X, y: TABLE.HEIGHT + 660, z: 980 }
        : { x: TABLE.CENTER_X, y: TABLE.HEIGHT + 470, z: 760 };
    } else if (this.overviewMode) {
      // User-toggled 3D elevated overview from current shooting side
      const a = this._camAngle;
      const dist = isPortraitPhone ? 920 : 680;
      const height = isPortraitPhone ? 880 : 640;
      wantTarget = { x: TABLE.CENTER_X, y: TABLE.CENTER_Y, z: 0 };
      wantEye = {
        x: TABLE.CENTER_X - Math.cos(a) * dist * 0.55,
        y: TABLE.CENTER_Y - Math.sin(a) * dist * 0.55 + (Math.abs(Math.cos(a)) > 0.7 ? 240 : 0),
        z: height,
      };
    } else if (simulating && this.r2d.strikeAnim <= 0.12) {
      // Broadcast action camera: after the 3D cue finishes its forward thrust, lift smoothly
      // above the shooter's vantage so you watch the whole break/run clearly!
      const a = this._camAngle;
      const anchorX = cue && !cue.pocketed ? cue.x * 0.35 + TABLE.CENTER_X * 0.65 : TABLE.CENTER_X;
      const anchorY = cue && !cue.pocketed ? cue.y * 0.35 + TABLE.CENTER_Y * 0.65 : TABLE.CENTER_Y;
      const pullDist = isPortraitPhone ? 680 : 540;
      const elev = isPortraitPhone ? 580 : 440;
      wantTarget = { x: anchorX, y: anchorY, z: 10 };
      wantEye = {
        x: anchorX - Math.cos(a) * pullDist,
        y: anchorY - Math.sin(a) * pullDist,
        z: elev,
      };
    } else if (simulating && this.r2d.strikeAnim > 0.12) {
      // Hold low shooter camera briefly during the cue strike thrust so you feel the impact!
      wantEye = { ...this.eye };
      wantTarget = { ...this.target };
    } else if (cue && !cue.pocketed) {
      // AUTHENTIC REAL BILLIARDS SHOOTER PERSPECTIVE: crouched behind cue ball looking down the cue stick!
      const activeAngle = !canControl && remoteAim?.visible ? remoteAim.angle : aim.angle;
      const aimSmoothing = canControl ? Math.min(1, dt * 18) : Math.min(1, dt * 8);
      this._camAngle = this._camInitialized
        ? lerpAngle(this._camAngle, activeAngle, aimSmoothing)
        : activeAngle;
      instantAngle = !this._camInitialized;

      const a = this._camAngle;
      const cos = Math.cos(a);
      const sin = Math.sin(a);
      const pitch = this.shooterPitch; // 0.16 (low pro chin-on-cue) .. 0.95 (standing tall)
      const backDist = (isPortraitPhone ? 295 : 235) + (pitch - 0.25) * 145;
      const eyeHeight = R + 22 + Math.sin(pitch) * backDist * 0.92;
      const lookAhead = 250 - (pitch - 0.25) * 90;

      wantEye = {
        x: cue.x - cos * backDist * Math.cos(pitch * 0.55),
        y: cue.y - sin * backDist * Math.cos(pitch * 0.55),
        z: eyeHeight,
      };
      wantTarget = {
        x: cue.x + cos * lookAhead,
        y: cue.y + sin * lookAhead,
        z: R * 0.72,
      };
    } else {
      wantTarget = { x: TABLE.CENTER_X, y: TABLE.CENTER_Y, z: 0 };
      wantEye = { x: TABLE.CENTER_X, y: TABLE.HEIGHT + 440, z: 540 };
    }

    if (!this._camInitialized || instantAngle) {
      this.eye = { ...wantEye };
      this.target = { ...wantTarget };
      this._camInitialized = true;
    } else {
      const s = simulating || this.overviewMode || isPlacingBall
        ? Math.min(1, dt * 5.2)
        : Math.min(1, dt * 14);
      this.eye.x += (wantEye.x - this.eye.x) * s;
      this.eye.y += (wantEye.y - this.eye.y) * s;
      this.eye.z += (wantEye.z - this.eye.z) * s;
      this.target.x += (wantTarget.x - this.target.x) * s;
      this.target.y += (wantTarget.y - this.target.y) * s;
      this.target.z += (wantTarget.z - this.target.z) * s;
    }

    // Build orthonormal camera basis matching 2D handedness (+Y = right when looking along +X, +Z = UP)
    this.camFwd = vNorm(vSub(this.target, this.eye));
    const worldUp = { x: 0, y: 0, z: 1 };
    const rightRaw = vCross(worldUp, this.camFwd);
    if (Math.hypot(rightRaw.x, rightRaw.y, rightRaw.z) < 1e-4) {
      this.camRight = { x: 1, y: 0, z: 0 };
    } else {
      this.camRight = vNorm(rightRaw);
    }
    this.camUp = vNorm(vCross(this.camFwd, this.camRight));
  }

  /**
   * Render one full 3D frame.
   */
  render(scene, dt = 1 / 60) {
    const {
      balls,
      gameState,
      aim,
      canControl,
      isPlacingBall,
      cuePreviewPos,
      legalTargets,
      remoteAim,
      showAimGuide = true,
      simulating = false,
    } = scene;

    this.resize();
    this._updateCamera(scene, dt);

    const ctx = this.ctx;
    const theme = FELT_THEMES[this.r2d.themeKey] || FELT_THEMES.emerald;

    ctx.save();
    ctx.scale(this.dpr, this.dpr);

    // 1. Atmospheric Billiards Parlor Backdrop + Overhead Lamp Glow
    this._drawLoungeBackdrop(ctx);

    // 2. 3D Table: Cabinet Aprons, Felt Slate, Markings, 3D Cushions, Walnut Rails, Brass Plates & Pockets
    this._drawTable3D(ctx, theme);

    // 3. Ball-in-Hand 3D valid placement zone
    if (canControl && !simulating && gameState?.ballInHand && isPlacingBall) {
      this._drawBallInHandZone3D(ctx, gameState.kitchenOnly);
    }

    // 4. 3D Aiming Guide on the table plane (drawn before balls so balls naturally sit cleanly on top!)
    const cueBall = balls.find((b) => b.id === 0);
    if (cueBall && !cueBall.pocketed && !isPlacingBall && !simulating && showAimGuide) {
      if (canControl) {
        this._drawAimGuide3D(ctx, balls, aim.angle, legalTargets, false);
      } else if (remoteAim && remoteAim.visible) {
        this._drawAimGuide3D(ctx, balls, remoteAim.angle, null, true);
      }
    }

    // 5. Collect & Depth-Sort all 3D balls + pocket-dropping balls + Ball-in-Hand preview (back -> front)
    const renderables = [];

    for (const anim of this.r2d.dropAnims) {
      const t = Math.min(1, anim.progress);
      const ease = t * t;
      const bx = anim.fromX + (anim.pocketX - anim.fromX) * ease;
      const by = anim.fromY + (anim.pocketY - anim.fromY) * ease;
      const bz = R - ease * R * 1.9;
      const c = this._worldToCam({ x: bx, y: by, z: bz });
      if (c.z >= NEAR_Z) {
        renderables.push({
          depth: c.z,
          draw: () => {
            ctx.save();
            ctx.globalAlpha = Math.max(0, 1 - ease * 1.1);
            this._drawBall3DPersp(ctx, anim.id, bx, by, bz, R * Math.max(0.45, 1 - ease * 0.4), anim.rot, false);
            ctx.restore();
          },
        });
      }
    }

    for (const b of balls) {
      if (b.pocketed) continue;
      if (isPlacingBall && canControl && b.id === 0) continue;
      const c = this._worldToCam({ x: b.x, y: b.y, z: R });
      if (c.z < NEAR_Z) continue;
      const isLegal = !!(
        canControl &&
        !simulating &&
        !isPlacingBall &&
        legalTargets &&
        legalTargets.length > 0 &&
        legalTargets.length <= 8 &&
        legalTargets.includes(b.id)
      );
      renderables.push({
        depth: c.z,
        draw: () => {
          const rot = this.r2d.ballRots.get(b.id) || [1, 0, 0, 0, 1, 0, 0, 0, 1];
          this._drawBall3DPersp(ctx, b.id, b.x, b.y, R, R, rot, isLegal);
        },
      });
    }

    // Ball-in-hand cue preview
    if (canControl && !simulating && gameState?.ballInHand && isPlacingBall && cuePreviewPos) {
      const valid = isValidCuePlacement(balls, cuePreviewPos.x, cuePreviewPos.y, gameState.kitchenOnly);
      const c = this._worldToCam({ x: cuePreviewPos.x, y: cuePreviewPos.y, z: R });
      if (c.z >= NEAR_Z) {
        renderables.push({
          depth: c.z,
          draw: () => {
            const rot = this.r2d.ballRots.get(0) || [1, 0, 0, 0, 1, 0, 0, 0, 1];
            ctx.save();
            ctx.globalAlpha = 0.9;
            this._drawBall3DPersp(ctx, 0, cuePreviewPos.x, cuePreviewPos.y, R, R, rot, false);
            const sp = this._camToScreen(c);
            const sr = (R / c.z) * this.focal;
            ctx.beginPath();
            ctx.arc(sp.x, sp.y, sr + 5, 0, Math.PI * 2);
            ctx.strokeStyle = valid ? '#4ade80' : '#f87171';
            ctx.lineWidth = 2.6;
            ctx.setLineDash([5, 4]);
            ctx.stroke();
            ctx.restore();
          },
        });
      }
    }

    // Painter's depth sort: farthest first
    renderables.sort((a, b) => b.depth - a.depth);
    for (const item of renderables) item.draw();

    // 6. 3D Particles (chalk dust & collision sparks)
    for (const p of this.r2d.particles) {
      const c = this._worldToCam({ x: p.x, y: p.y, z: R + p.life * 32 });
      if (c.z < NEAR_Z) continue;
      const sp = this._camToScreen(c);
      const alpha = Math.max(0, 1 - p.life / p.maxLife);
      const sz = Math.max(1.2, (p.size / c.z) * this.focal * 0.65);
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.arc(sp.x, sp.y, sz, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // 7. True 3D Tapered Cue Stick (drawn foreground so it extends naturally from shooter's hand to the cue ball!)
    if (!isPlacingBall) {
      if (canControl && cueBall && !cueBall.pocketed && !simulating) {
        const pullback = aim.power * 130;
        this._drawCueStick3D(ctx, cueBall.x, cueBall.y, aim.angle, pullback, aim.spinX, aim.spinY, false, aim.locked);
      } else if (this.r2d.strikeAnim > 0) {
        // Forward strike thrust follow-through animation!
        const thrust = -34 * Math.sin((1 - this.r2d.strikeAnim) * Math.PI * 0.85);
        this._drawCueStick3D(
          ctx,
          this._strikeCueStart.x,
          this._strikeCueStart.y,
          this._strikeAngle,
          thrust,
          this._strikeSpinX,
          this._strikeSpinY,
          false,
          false
        );
      } else if (!canControl && !simulating && cueBall && !cueBall.pocketed && remoteAim && remoteAim.visible) {
        this._drawCueStick3D(ctx, cueBall.x, cueBall.y, remoteAim.angle, remoteAim.power * 130, 0, 0, true, false);
      }
    }

    ctx.restore();
  }

  _drawLoungeBackdrop(ctx) {
    const w = this.cssW;
    const h = this.cssH;
    const bg = ctx.createLinearGradient(0, 0, 0, h);
    bg.addColorStop(0, '#070c11');
    bg.addColorStop(0.36, '#101c26');
    bg.addColorStop(0.62, '#0c151d');
    bg.addColorStop(1, '#05080b');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    // Subtle warm overhead billiard-lamp pool of light in the upper center
    const lamp = ctx.createRadialGradient(w * 0.5, h * 0.14, 10, w * 0.5, h * 0.25, Math.max(w, h) * 0.65);
    lamp.addColorStop(0, 'rgba(255, 224, 155, 0.11)');
    lamp.addColorStop(0.45, 'rgba(42, 110, 82, 0.06)');
    lamp.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = lamp;
    ctx.fillRect(0, 0, w, h);
  }

  _drawTable3D(ctx, theme) {
    const W = TABLE.WIDTH;
    const H = TABLE.HEIGHT;
    const c = TABLE.CORNER_CUT;
    const s = TABLE.SIDE_HALF;
    const Rw = RAIL_W;
    const Cw = CUSHION_W;

    // 1. Dark Table Cabinet Skirt (4 outer vertical aprons below z=RAIL_H -> z=-CABINET_DEPTH)
    const aprons = [
      {
        pts: [
          { x: -Rw, y: -Rw, z: RAIL_H },
          { x: W + Rw, y: -Rw, z: RAIL_H },
          { x: W + Rw, y: -Rw, z: -CABINET_DEPTH },
          { x: -Rw, y: -Rw, z: -CABINET_DEPTH },
        ],
        visible: this.eye.y < -Rw,
      },
      {
        pts: [
          { x: -Rw, y: H + Rw, z: RAIL_H },
          { x: W + Rw, y: H + Rw, z: RAIL_H },
          { x: W + Rw, y: H + Rw, z: -CABINET_DEPTH },
          { x: -Rw, y: H + Rw, z: -CABINET_DEPTH },
        ],
        visible: this.eye.y > H + Rw,
      },
      {
        pts: [
          { x: -Rw, y: -Rw, z: RAIL_H },
          { x: -Rw, y: H + Rw, z: RAIL_H },
          { x: -Rw, y: H + Rw, z: -CABINET_DEPTH },
          { x: -Rw, y: -Rw, z: -CABINET_DEPTH },
        ],
        visible: this.eye.x < -Rw,
      },
      {
        pts: [
          { x: W + Rw, y: -Rw, z: RAIL_H },
          { x: W + Rw, y: H + Rw, z: RAIL_H },
          { x: W + Rw, y: H + Rw, z: -CABINET_DEPTH },
          { x: W + Rw, y: -Rw, z: -CABINET_DEPTH },
        ],
        visible: this.eye.x > W + Rw,
      },
    ];
    for (const ap of aprons) {
      if (ap.visible) {
        this._drawPoly3D(ctx, ap.pts, theme.woodOuter, 'rgba(0,0,0,0.45)', 1.2);
      }
    }

    // 2. Baize Felt Slate Bed (z = 0) with overhead lamp gradient approximated across table screen bounds
    const bedPad = Cw;
    const feltCorners = [
      { x: -bedPad, y: -bedPad, z: 0 },
      { x: W + bedPad, y: -bedPad, z: 0 },
      { x: W + bedPad, y: H + bedPad, z: 0 },
      { x: -bedPad, y: H + bedPad, z: 0 },
    ];
    const centerScr = this.projectPoint({ x: W * 0.5, y: H * 0.5, z: 0 }) || { x: this.cx, y: this.cy };
    const feltGrad = ctx.createRadialGradient(
      centerScr.x, centerScr.y, 20,
      centerScr.x, centerScr.y, Math.max(this.cssW, this.cssH) * 0.72
    );
    feltGrad.addColorStop(0, theme.feltLight);
    feltGrad.addColorStop(0.55, theme.feltMid);
    feltGrad.addColorStop(1, theme.feltDark);
    this._drawPoly3D(ctx, feltCorners, feltGrad);

    // Subtle felt inner edge shadow band along all 4 rails for 3D depth grounding
    const sh = 24;
    this._drawPoly3D(ctx, [{ x: 0, y: 0, z: 0.2 }, { x: W, y: 0, z: 0.2 }, { x: W, y: sh, z: 0.2 }, { x: 0, y: sh, z: 0.2 }], 'rgba(0,0,0,0.16)');
    this._drawPoly3D(ctx, [{ x: 0, y: H - sh, z: 0.2 }, { x: W, y: H - sh, z: 0.2 }, { x: W, y: H, z: 0.2 }, { x: 0, y: H, z: 0.2 }], 'rgba(0,0,0,0.16)');
    this._drawPoly3D(ctx, [{ x: 0, y: 0, z: 0.2 }, { x: sh, y: 0, z: 0.2 }, { x: sh, y: H, z: 0.2 }, { x: 0, y: H, z: 0.2 }], 'rgba(0,0,0,0.16)');
    this._drawPoly3D(ctx, [{ x: W - sh, y: 0, z: 0.2 }, { x: W, y: 0, z: 0.2 }, { x: W, y: H, z: 0.2 }, { x: W - sh, y: H, z: 0.2 }], 'rgba(0,0,0,0.16)');

    // 3. Baize Markings (Head String + Head/Center/Foot Spots)
    this._drawLine3D(
      ctx,
      { x: TABLE.HEAD_STRING_X, y: 4, z: 0.4 },
      { x: TABLE.HEAD_STRING_X, y: H - 4, z: 0.4 },
      theme.lineColor,
      1.5
    );
    for (const sp of [
      { x: TABLE.HEAD_STRING_X, y: TABLE.CENTER_Y, rad: 4.5 },
      { x: TABLE.CENTER_X, y: TABLE.CENTER_Y, rad: 4.0 },
      { x: TABLE.FOOT_SPOT_X, y: TABLE.FOOT_SPOT_Y, rad: 5.5 },
    ]) {
      this._drawFlatDisc3D(ctx, sp.x, sp.y, 0.5, sp.rad, theme.lineColor);
    }

    // 4. 6 Recessed 3D Dark Pocket Drop Wells on the slate
    for (const p of POCKETS) {
      this._drawFlatDisc3D(ctx, p.x, p.y, 0.6, p.visualRadius + 3.5, '#251710');
      this._drawFlatDisc3D(ctx, p.x, p.y, 0.8, p.visualRadius, '#050608');
    }

    // 5. 6 3D Extruded Cushion Rails (top cloth face + angled inward rubber cushion wall!)
    const cushionDefs = [
      // Top-left: inner edge y=0, outer y=-Cw
      {
        inner: [{ x: c, y: 0 }, { x: W / 2 - s, y: 0 }],
        outer: [{ x: c - 13, y: -Cw }, { x: W / 2 - s - 5, y: -Cw }],
        wallVisible: this.eye.y > 0,
      },
      // Top-right
      {
        inner: [{ x: W / 2 + s, y: 0 }, { x: W - c, y: 0 }],
        outer: [{ x: W / 2 + s + 5, y: -Cw }, { x: W - c + 13, y: -Cw }],
        wallVisible: this.eye.y > 0,
      },
      // Bottom-left
      {
        inner: [{ x: W / 2 - s, y: H }, { x: c, y: H }],
        outer: [{ x: W / 2 - s - 5, y: H + Cw }, { x: c - 13, y: H + Cw }],
        wallVisible: this.eye.y < H,
      },
      // Bottom-right
      {
        inner: [{ x: W - c, y: H }, { x: W / 2 + s, y: H }],
        outer: [{ x: W - c + 13, y: H + Cw }, { x: W / 2 + s + 5, y: H + Cw }],
        wallVisible: this.eye.y < H,
      },
      // Left rail
      {
        inner: [{ x: 0, y: H - c }, { x: 0, y: c }],
        outer: [{ x: -Cw, y: H - c + 13 }, { x: -Cw, y: c - 13 }],
        wallVisible: this.eye.x > 0,
      },
      // Right rail
      {
        inner: [{ x: W, y: c }, { x: W, y: H - c }],
        outer: [{ x: W + Cw, y: c - 13 }, { x: W + Cw, y: H - c + 13 }],
        wallVisible: this.eye.x < W,
      },
    ];

    for (const cs of cushionDefs) {
      // Inner vertical cushion nose face (z=0 .. CUSHION_H)
      if (cs.wallVisible) {
        this._drawPoly3D(
          ctx,
          [
            { x: cs.inner[0].x, y: cs.inner[0].y, z: 0 },
            { x: cs.inner[1].x, y: cs.inner[1].y, z: 0 },
            { x: cs.inner[1].x, y: cs.inner[1].y, z: CUSHION_H },
            { x: cs.inner[0].x, y: cs.inner[0].y, z: CUSHION_H },
          ],
          theme.cushionDark,
          'rgba(0,0,0,0.35)',
          1
        );
      }
      // Pocket jaw end-cap faces
      this._drawPoly3D(
        ctx,
        [
          { x: cs.inner[0].x, y: cs.inner[0].y, z: 0 },
          { x: cs.outer[0].x, y: cs.outer[0].y, z: 0 },
          { x: cs.outer[0].x, y: cs.outer[0].y, z: CUSHION_H },
          { x: cs.inner[0].x, y: cs.inner[0].y, z: CUSHION_H },
        ],
        theme.cushionDark
      );
      this._drawPoly3D(
        ctx,
        [
          { x: cs.inner[1].x, y: cs.inner[1].y, z: 0 },
          { x: cs.outer[1].x, y: cs.outer[1].y, z: 0 },
          { x: cs.outer[1].x, y: cs.outer[1].y, z: CUSHION_H },
          { x: cs.inner[1].x, y: cs.inner[1].y, z: CUSHION_H },
        ],
        theme.cushionDark
      );
      // Top bevelled cloth cushion top face
      this._drawPoly3D(
        ctx,
        [
          { x: cs.inner[0].x, y: cs.inner[0].y, z: CUSHION_H },
          { x: cs.inner[1].x, y: cs.inner[1].y, z: CUSHION_H },
          { x: cs.outer[1].x, y: cs.outer[1].y, z: RAIL_H - 2 },
          { x: cs.outer[0].x, y: cs.outer[0].y, z: RAIL_H - 2 },
        ],
        theme.cushionLight,
        'rgba(255,255,255,0.12)',
        1
      );
    }

    // 6. Outer Walnut Wooden Top Rails (z = RAIL_H) + 3D Brass Corner Castings
    const woodRails = [
      // Top wood rail
      [
        { x: -Rw, y: -Rw, z: RAIL_H },
        { x: W + Rw, y: -Rw, z: RAIL_H },
        { x: W + Cw, y: -Cw, z: RAIL_H },
        { x: -Cw, y: -Cw, z: RAIL_H },
      ],
      // Bottom wood rail
      [
        { x: -Cw, y: H + Cw, z: RAIL_H },
        { x: W + Cw, y: H + Cw, z: RAIL_H },
        { x: W + Rw, y: H + Rw, z: RAIL_H },
        { x: -Rw, y: H + Rw, z: RAIL_H },
      ],
      // Left wood rail
      [
        { x: -Rw, y: -Rw, z: RAIL_H },
        { x: -Cw, y: -Cw, z: RAIL_H },
        { x: -Cw, y: H + Cw, z: RAIL_H },
        { x: -Rw, y: H + Rw, z: RAIL_H },
      ],
      // Right wood rail
      [
        { x: W + Cw, y: -Cw, z: RAIL_H },
        { x: W + Rw, y: -Rw, z: RAIL_H },
        { x: W + Rw, y: H + Rw, z: RAIL_H },
        { x: W + Cw, y: H + Cw, z: RAIL_H },
      ],
    ];
    for (let i = 0; i < woodRails.length; i++) {
      this._drawPoly3D(
        ctx,
        woodRails[i],
        i % 2 === 0 ? theme.woodMid : theme.woodHighlight,
        'rgba(255, 224, 185, 0.14)',
        1.1
      );
    }

    // 3D Brass corner & side pocket trim caps on top of wood rails
    const brassCorners = [
      [{ x: -Rw, y: -Rw, z: RAIL_H + 0.8 }, { x: 26, y: -Rw, z: RAIL_H + 0.8 }, { x: 26, y: -Cw, z: RAIL_H + 0.8 }, { x: -Cw, y: -Cw, z: RAIL_H + 0.8 }, { x: -Cw, y: 26, z: RAIL_H + 0.8 }, { x: -Rw, y: 26, z: RAIL_H + 0.8 }],
      [{ x: W + Rw, y: -Rw, z: RAIL_H + 0.8 }, { x: W - 26, y: -Rw, z: RAIL_H + 0.8 }, { x: W - 26, y: -Cw, z: RAIL_H + 0.8 }, { x: W + Cw, y: -Cw, z: RAIL_H + 0.8 }, { x: W + Cw, y: 26, z: RAIL_H + 0.8 }, { x: W + Rw, y: 26, z: RAIL_H + 0.8 }],
      [{ x: -Rw, y: H + Rw, z: RAIL_H + 0.8 }, { x: 26, y: H + Rw, z: RAIL_H + 0.8 }, { x: 26, y: H + Cw, z: RAIL_H + 0.8 }, { x: -Cw, y: H + Cw, z: RAIL_H + 0.8 }, { x: -Cw, y: H - 26, z: RAIL_H + 0.8 }, { x: -Rw, y: H - 26, z: RAIL_H + 0.8 }],
      [{ x: W + Rw, y: H + Rw, z: RAIL_H + 0.8 }, { x: W - 26, y: H + Rw, z: RAIL_H + 0.8 }, { x: W - 26, y: H + Cw, z: RAIL_H + 0.8 }, { x: W + Cw, y: H + Cw, z: RAIL_H + 0.8 }, { x: W + Cw, y: H - 26, z: RAIL_H + 0.8 }, { x: W + Rw, y: H - 26, z: RAIL_H + 0.8 }],
      // Side pocket brass plates
      [{ x: W / 2 - 38, y: -Rw, z: RAIL_H + 0.8 }, { x: W / 2 + 38, y: -Rw, z: RAIL_H + 0.8 }, { x: W / 2 + 34, y: -Cw, z: RAIL_H + 0.8 }, { x: W / 2 - 34, y: -Cw, z: RAIL_H + 0.8 }],
      [{ x: W / 2 - 38, y: H + Rw, z: RAIL_H + 0.8 }, { x: W / 2 + 38, y: H + Rw, z: RAIL_H + 0.8 }, { x: W / 2 + 34, y: H + Cw, z: RAIL_H + 0.8 }, { x: W / 2 - 34, y: H + Cw, z: RAIL_H + 0.8 }],
    ];
    for (const bc of brassCorners) {
      this._drawPoly3D(ctx, bc, theme.brassMid, theme.brassLight, 0.9);
    }

    // Carve deep 3D recessed pocket openings cleanly through the rail/brass corner seam
    for (const p of POCKETS) {
      const ox = p.corner ? (p.x < 500 ? -6 : 6) : 0;
      const oy = p.corner ? (p.y < 250 ? -6 : 6) : (p.y < 250 ? -6 : 6);
      this._drawFlatDisc3D(ctx, p.x + ox, p.y + oy, RAIL_H * 0.55, p.visualRadius * 0.9, '#17100c');
      this._drawFlatDisc3D(ctx, p.x + ox * 0.6, p.y + oy * 0.6, RAIL_H * 0.58, p.visualRadius * 0.78, '#040507');
    }

    // 7. 18 Brass Diamond Rail Sights on z = RAIL_H + 0.7
    const midOff = (Cw + Rw) * 0.5;
    const drawSight = (dx, dy) => {
      const sz = 4.2;
      this._drawPoly3D(
        ctx,
        [
          { x: dx, y: dy - sz, z: RAIL_H + 0.9 },
          { x: dx + sz * 0.75, y: dy, z: RAIL_H + 0.9 },
          { x: dx, y: dy + sz, z: RAIL_H + 0.9 },
          { x: dx - sz * 0.75, y: dy, z: RAIL_H + 0.9 },
        ],
        theme.brassLight
      );
    };
    for (let i = 1; i <= 7; i++) {
      if (i === 4) continue;
      const x = (W * i) / 8;
      drawSight(x, -midOff);
      drawSight(x, H + midOff);
    }
    for (let i = 1; i <= 3; i++) {
      const y = (H * i) / 4;
      drawSight(-midOff, y);
      drawSight(W + midOff, y);
    }
  }

  _drawFlatDisc3D(ctx, x, y, z, radius, fillStyle, strokeStyle = null, lineWidth = 1) {
    const pts = [];
    const segs = 16;
    for (let i = 0; i < segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      pts.push({ x: x + Math.cos(a) * radius, y: y + Math.sin(a) * radius, z });
    }
    this._drawPoly3D(ctx, pts, fillStyle, strokeStyle, lineWidth);
  }

  _drawBallInHandZone3D(ctx, kitchenOnly) {
    const x0 = R + 2;
    const x1 = kitchenOnly ? TABLE.HEAD_STRING_X : TABLE.WIDTH - R - 2;
    const y0 = R + 2;
    const y1 = TABLE.HEIGHT - R - 2;
    const pulse = 0.5 + 0.5 * Math.sin(performance.now() * 0.004);
    this._drawPoly3D(
      ctx,
      [
        { x: x0, y: y0, z: 1.5 },
        { x: x1, y: y0, z: 1.5 },
        { x: x1, y: y1, z: 1.5 },
        { x: x0, y: y1, z: 1.5 },
      ],
      `rgba(74, 222, 128, ${0.08 + pulse * 0.05})`,
      `rgba(134, 239, 172, ${0.5 + pulse * 0.25})`,
      2
    );
  }

  _drawBall3DPersp(ctx, id, bx, by, bz, radius, rot, highlightLegal) {
    // 1. Perspective-projected contact shadow directly on felt z = 0.6
    if (bz > 2) {
      const shDx = (bx - TABLE.CENTER_X) * 0.015;
      const shDy = (by - TABLE.CENTER_Y) * 0.015;
      this._drawFlatDisc3D(ctx, bx + shDx, by + shDy, 0.7, radius * 1.05, 'rgba(0, 0, 0, 0.42)');
      this._drawFlatDisc3D(ctx, bx + shDx * 0.5, by + shDy * 0.5, 0.8, radius * 0.72, 'rgba(0, 0, 0, 0.26)');
    }

    // 2. Subtle legal target ring on felt
    if (highlightLegal) {
      const pulse = 0.5 + 0.5 * Math.sin(performance.now() * 0.0045);
      const col = id === 8 || id === 9
        ? `rgba(255, 214, 102, ${0.42 + pulse * 0.3})`
        : `rgba(255, 255, 255, ${0.22 + pulse * 0.22})`;
      this._drawFlatDisc3D(ctx, bx, by, 1.0, radius + 4.5 + pulse * 1.5, null, col, 1.8);
    }

    // 3. Project ball sphere center & perspective radius
    const c = this._worldToCam({ x: bx, y: by, z: bz });
    if (c.z < NEAR_Z) return;
    const sp = this._camToScreen(c);
    const sr = (radius / c.z) * this.focal;
    if (sr < 1.2) return;

    const def = BALL_DEFS[id] || BALL_DEFS[0];

    // Convert ball's 3 world basis axes into camera screen space:
    // screenX = v · camRight, screenY = -(v · camUp), frontZ = -(v · camFwd)
    const toCamAxis = (wx, wy, wz) => {
      const v = { x: wx, y: wy, z: wz };
      return [
        vDot(v, this.camRight),
        -vDot(v, this.camUp),
        -vDot(v, this.camFwd),
      ];
    };

    const [xx, xy, xz] = toCamAxis(rot[0], rot[3], rot[6]);
    const [yx, yy, yz] = toCamAxis(rot[1], rot[4], rot[7]);
    const [zx, zy, zz] = toCamAxis(rot[2], rot[5], rot[8]);

    ctx.save();
    ctx.translate(sp.x, sp.y);

    // Clip to sphere disk
    ctx.save();
    ctx.beginPath();
    ctx.arc(0, 0, sr, 0, Math.PI * 2);
    ctx.clip();

    ctx.fillStyle = def.color;
    ctx.fillRect(-sr - 1, -sr - 1, sr * 2 + 2, sr * 2 + 2);

    if (id === 0) {
      // Pro Cup Cue Ball: 6 crimson spin spots visible from 3D shooter perspective!
      const spots = [
        [xx, xy, xz], [-xx, -xy, -xz],
        [yx, yy, yz], [-yx, -yy, -yz],
        [zx, zy, zz], [-zx, -zy, -zz],
      ];
      for (const [sx, sy, sz] of spots) {
        if (sz > -0.15) {
          drawSphericalCap(ctx, sx, sy, sz, 0.976, sr, '#c82333');
        }
      }
    } else {
      if (def.stripe) {
        drawSphericalCap(ctx, yx, yy, yz, 0.58, sr, '#f7f3e8');
        drawSphericalCap(ctx, -yx, -yy, -yz, 0.58, sr, '#f7f3e8');
      }

      const sign = zz >= 0 ? 1 : -1;
      const mz = zz * sign;
      if (mz > 0.05) {
        const mx = zx * sign;
        const my = zy * sign;
        drawSphericalCap(ctx, mx, my, mz, 0.895, sr, '#faf7f0');

        if (mz > 0.25 && sr >= 6.5) {
          ctx.save();
          const tx0 = xx * sign, ty0 = xy * sign;
          const tx1 = yx, ty1 = yy;
          ctx.transform(tx0, ty0, tx1, ty1, mx * sr * 0.96, my * sr * 0.96);
          ctx.fillStyle = '#111317';
          ctx.font = `800 ${id >= 10 ? sr * 0.62 : sr * 0.72}px system-ui, -apple-system, sans-serif`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(def.label, 0, 0.4);
          if (id === 6 || id === 9) {
            ctx.fillRect(-sr * 0.2, sr * 0.28, sr * 0.4, Math.max(1, sr * 0.08));
          }
          ctx.restore();
        }
      }
    }

    // Overhead 3D spherical lighting + rim AO + glossy reflection
    const shadeGrad = ctx.createRadialGradient(-sr * 0.24, -sr * 0.42, sr * 0.1, 0, sr * 0.1, sr * 1.15);
    shadeGrad.addColorStop(0, 'rgba(255, 255, 255, 0.22)');
    shadeGrad.addColorStop(0.42, 'rgba(255, 255, 255, 0)');
    shadeGrad.addColorStop(0.78, 'rgba(0, 0, 0, 0.22)');
    shadeGrad.addColorStop(1, 'rgba(0, 0, 0, 0.52)');
    ctx.fillStyle = shadeGrad;
    ctx.fillRect(-sr - 1, -sr - 1, sr * 2 + 2, sr * 2 + 2);

    // Crisp top overhead specular highlight
    ctx.beginPath();
    ctx.ellipse(-sr * 0.22, -sr * 0.42, sr * 0.30, sr * 0.16, -0.25, 0, Math.PI * 2);
    const spec = ctx.createRadialGradient(-sr * 0.22, -sr * 0.43, 0.5, -sr * 0.22, -sr * 0.42, sr * 0.32);
    spec.addColorStop(0, 'rgba(255, 255, 255, 0.88)');
    spec.addColorStop(0.6, 'rgba(255, 255, 255, 0.28)');
    spec.addColorStop(1, 'rgba(255, 255, 255, 0)');
    ctx.fillStyle = spec;
    ctx.fill();

    ctx.restore(); // end sphere clip

    ctx.beginPath();
    ctx.arc(0, 0, sr, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.26)';
    ctx.lineWidth = Math.max(0.7, Math.min(1.4, sr * 0.04));
    ctx.stroke();

    ctx.restore();
  }

  _drawAimGuide3D(ctx, balls, angle, legalTargets, isRemote) {
    const preview = computeAimPreview(balls, angle);
    if (!preview) return;

    const hitLegal =
      preview.hitBallId === null ||
      !legalTargets ||
      legalTargets.length === 0 ||
      legalTargets.includes(preview.hitBallId);

    const primary = isRemote
      ? 'rgba(251, 191, 36, 0.52)'
      : hitLegal
        ? 'rgba(255, 255, 255, 0.82)'
        : 'rgba(248, 113, 113, 0.88)';

    // Primary dotted sightline from cue ball to ghost ball along felt plane
    this._drawLine3D(
      ctx,
      { x: preview.startX, y: preview.startY, z: 2.2 },
      { x: preview.ghostX, y: preview.ghostY, z: 2.2 },
      primary,
      isRemote ? 1.5 : 2.0,
      [7, 6]
    );

    // 3D Ghost ball footprint ring on the felt + translucent ghost sphere outline
    this._drawFlatDisc3D(
      ctx,
      preview.ghostX,
      preview.ghostY,
      1.8,
      R,
      hitLegal ? 'rgba(255,255,255,0.08)' : 'rgba(248,113,113,0.16)',
      primary,
      1.7
    );

    // Shortened object-ball travel vector
    if (preview.targetLine) {
      const tl = preview.targetLine;
      this._drawLine3D(
        ctx,
        { x: tl.x1, y: tl.y1, z: 2.5 },
        { x: tl.x2, y: tl.y2, z: 2.5 },
        isRemote
          ? 'rgba(251, 191, 36, 0.55)'
          : hitLegal
            ? 'rgba(134, 239, 172, 0.92)'
            : 'rgba(248, 113, 113, 0.78)',
        2.4
      );
    }

    // Shortened cue-ball tangent deflection line
    if (preview.deflectLine) {
      const dl = preview.deflectLine;
      this._drawLine3D(
        ctx,
        { x: dl.x1, y: dl.y1, z: 2.2 },
        { x: dl.x2, y: dl.y2, z: 2.2 },
        isRemote ? 'rgba(251, 191, 36, 0.35)' : 'rgba(255, 255, 255, 0.48)',
        1.5,
        [4, 4]
      );
    }
  }

  /**
   * Draw an authentic 3D tapered cue stick pointing directly at the (spinX, spinY) strike point
   * on the back face of the cue ball, extending naturally back toward the shooter!
   */
  _drawCueStick3D(ctx, cueX, cueY, angle, pullbackPx, spinX, spinY, isRemote, locked) {
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    // Horizontal right vector relative to shot line (matches +spinX = right English!)
    const rx = -sin;
    const ry = cos;

    // Exact tip contact offset on the rear face of the cue ball based on (spinX, spinY)!
    const offSide = (spinX || 0) * R * 0.62;
    const offVert = (spinY || 0) * R * 0.62;
    const tipDist = R + 9 + Math.max(-18, pullbackPx);
    // Slight realistic 5.5° cue elevation so shaft clears the rear wooden rail naturally
    const cueSlope = 0.095;

    const pointAlongCue = (d) => ({
      x: cueX - cos * d + rx * offSide,
      y: cueY - sin * d + ry * offSide,
      z: Math.max(4, R + offVert + (d - R) * cueSlope),
    });

    // 1. Cast soft 3D cue shadow onto the felt plane (z = 1.1)
    const shStart = pointAlongCue(tipDist);
    const shEnd = pointAlongCue(tipDist + 340);
    this._drawLine3D(
      ctx,
      { x: shStart.x + 3, y: shStart.y + 3, z: 1.1 },
      { x: shEnd.x + 6, y: shEnd.y + 6, z: 1.1 },
      'rgba(0, 0, 0, 0.34)',
      5.5
    );

    // 2. Render tapered 3D cue segments from FAR (butt near camera) or TIP -> BUTT cleanly
    // Drawing from tip toward butt ensures the thicker near-camera butt overlaps the tip accurately!
    const segments = [
      { d0: 0,   d1: 7,   r0: 2.7, r1: 3.0, color: '#2d7ecc', hi: '#67b0f5' }, // Chalked blue leather tip
      { d0: 7,   d1: 18,  r0: 3.0, r1: 3.3, color: '#f2eee4', hi: '#ffffff' }, // Ivory ferrule
      { d0: 18,  d1: 195, r0: 3.3, r1: 5.2, color: '#d7b076', hi: '#f6dfb6' }, // Maple shaft
      { d0: 195, d1: 205, r0: 5.2, r1: 5.4, color: '#d4ae54', hi: '#f7dc92' }, // Brass joint ring
      { d0: 205, d1: 265, r0: 5.4, r1: 6.2, color: isRemote ? '#4a2b18' : '#232934', hi: '#4c5669' }, // Forearm
      { d0: 265, d1: 365, r0: 6.2, r1: 7.2, color: isRemote ? '#26150c' : '#12161d', hi: '#2b323f' }, // Linen wrap
      { d0: 365, d1: 395, r0: 7.2, r1: 7.6, color: isRemote ? '#4a2b18' : '#1f2530', hi: '#465061' }, // Butt sleeve
    ];

    ctx.save();
    if (isRemote) ctx.globalAlpha = 0.78;

    for (const seg of segments) {
      const p0 = pointAlongCue(tipDist + seg.d0);
      const p1 = pointAlongCue(tipDist + seg.d1);
      let c0 = this._worldToCam(p0);
      let c1 = this._worldToCam(p1);
      if (c0.z < NEAR_Z && c1.z < NEAR_Z) continue;

      let r0 = seg.r0;
      let r1 = seg.r1;
      if (c0.z < NEAR_Z) {
        const t = (NEAR_Z - c0.z) / (c1.z - c0.z);
        c0 = { x: c0.x + (c1.x - c0.x) * t, y: c0.y + (c1.y - c0.y) * t, z: NEAR_Z };
        r0 = r0 + (r1 - r0) * t;
      } else if (c1.z < NEAR_Z) {
        const t = (NEAR_Z - c1.z) / (c0.z - c1.z);
        c1 = { x: c1.x + (c0.x - c1.x) * t, y: c1.y + (c0.y - c1.y) * t, z: NEAR_Z };
        r1 = r1 + (r0 - r1) * t;
      }

      const s0 = this._camToScreen(c0);
      const s1 = this._camToScreen(c1);
      const w0 = (r0 / c0.z) * this.focal;
      const w1 = (r1 / c1.z) * this.focal;

      const dx = s1.x - s0.x;
      const dy = s1.y - s0.y;
      const len = Math.hypot(dx, dy) || 1;
      const px = -dy / len;
      const py = dx / len;

      // Tapered 3D cylinder cross-section gradient for rounded wooden shine
      const grad = ctx.createLinearGradient(
        (s0.x + s1.x) * 0.5 - px * Math.max(w0, w1),
        (s0.y + s1.y) * 0.5 - py * Math.max(w0, w1),
        (s0.x + s1.x) * 0.5 + px * Math.max(w0, w1),
        (s0.y + s1.y) * 0.5 + py * Math.max(w0, w1)
      );
      grad.addColorStop(0, '#0c0d10');
      grad.addColorStop(0.28, seg.color);
      grad.addColorStop(0.55, seg.hi);
      grad.addColorStop(0.82, seg.color);
      grad.addColorStop(1, '#0b0c0e');

      ctx.beginPath();
      ctx.moveTo(s0.x + px * w0, s0.y + py * w0);
      ctx.lineTo(s1.x + px * w1, s1.y + py * w1);
      ctx.lineTo(s1.x - px * w1, s1.y - py * w1);
      ctx.lineTo(s0.x - px * w0, s0.y - py * w0);
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();
    }

    // Subtle Aim-Locked blue ring near ferrule
    if (locked && !isRemote) {
      const tipScr = this.projectPoint(pointAlongCue(tipDist + 8));
      if (tipScr) {
        ctx.beginPath();
        ctx.arc(tipScr.x, tipScr.y, 10, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(96, 165, 250, 0.85)';
        ctx.lineWidth = 2;
        ctx.stroke();
      }
    }

    ctx.restore();
  }
}
