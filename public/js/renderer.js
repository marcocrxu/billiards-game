/**
 * High-DPI Canvas 2D Billiards Renderer.
 * Features:
 * - Offscreen-cached handcrafted walnut & brass table with woven baize felt texture
 *   and overhead tournament lamp lighting (3 selectable felt themes).
 * - True 3D spherical rotation matrices per ball (stripes, numbers, and Pro Cup cue ball
 *   red spin dots all roll and tumble authentically in 3D space!).
 * - Pocket drop animations, chalk dust & impact sparks, ornate maple/ebony cue stick,
 *   ghost-ball aim guide with legal/illegal target coloring, and Ball-in-Hand overlays.
 */

import { TABLE, POCKETS, BALL_DEFS } from '../shared/constants.js';
import { computeAimPreview, isValidCuePlacement } from '../shared/physics.js';

const R = TABLE.BALL_RADIUS;
const RAIL = TABLE.RAIL_THICKNESS;
// Total world canvas size including wood rails + breathing shadow margin
export const WORLD_PAD = 28;
export const WORLD_WIDTH = TABLE.WIDTH + RAIL * 2 + WORLD_PAD * 2;
export const WORLD_HEIGHT = TABLE.HEIGHT + RAIL * 2 + WORLD_PAD * 2;
export const PLAY_ORIGIN_X = RAIL + WORLD_PAD;
export const PLAY_ORIGIN_Y = RAIL + WORLD_PAD;

export const FELT_THEMES = {
  emerald: {
    name: '经典祖母绿',
    feltLight: '#1c7c51',
    feltMid: '#13603e',
    feltDark: '#0b3d27',
    cushionLight: '#167249',
    cushionDark: '#093420',
    woodOuter: '#351c10',
    woodMid: '#59311b',
    woodHighlight: '#7a472a',
    brassLight: '#f3d487',
    brassMid: '#c69845',
    brassDark: '#6b4d1b',
    lineColor: 'rgba(235, 255, 245, 0.24)',
  },
  blue: {
    name: '赛事冠军蓝',
    feltLight: '#1d72a8',
    feltMid: '#145582',
    feltDark: '#0b3454',
    cushionLight: '#186799',
    cushionDark: '#082a45',
    woodOuter: '#271b16',
    woodMid: '#432d22',
    woodHighlight: '#614233',
    brassLight: '#eceef2',
    brassMid: '#adb6c4',
    brassDark: '#555d69',
    lineColor: 'rgba(230, 246, 255, 0.25)',
  },
  burgundy: {
    name: '复古酒红绒',
    feltLight: '#8e283b',
    feltMid: '#6b1a2a',
    feltDark: '#420d18',
    cushionLight: '#7c2032',
    cushionDark: '#360912',
    woodOuter: '#26130e',
    woodMid: '#452218',
    woodHighlight: '#633425',
    brassLight: '#f5d78e',
    brassMid: '#c79944',
    brassDark: '#6e4f1a',
    lineColor: 'rgba(255, 234, 238, 0.24)',
  },
};

// --- 3x3 rotation matrix helpers for true 3D ball rolling ---

function makeIdentityRot() {
  return [1, 0, 0, 0, 1, 0, 0, 0, 1];
}

function makeRandomInitialRot(seed) {
  // Deterministic tilted initial orientation so numbers & stripes look organic on rack
  const a = (seed * 1.618) % (Math.PI * 2);
  const b = ((seed * 2.718) % 1.1) - 0.55;
  const rot = makeIdentityRot();
  rotateMatrixAxis(rot, 0, 0, 1, a);
  rotateMatrixAxis(rot, 1, 0, 0, b);
  return rot;
}

/**
 * Left-multiply 3x3 matrix `m` (row-major) by rotation around unit axis (ux, uy, uz) by angle `theta`.
 */
function rotateMatrixAxis(m, ux, uy, uz, theta) {
  if (Math.abs(theta) < 1e-7) return;
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  const t = 1 - c;

  const r00 = t * ux * ux + c;
  const r01 = t * ux * uy - s * uz;
  const r02 = t * ux * uz + s * uy;
  const r10 = t * ux * uy + s * uz;
  const r11 = t * uy * uy + c;
  const r12 = t * uy * uz - s * ux;
  const r20 = t * ux * uz - s * uy;
  const r21 = t * uy * uz + s * ux;
  const r22 = t * uz * uz + c;

  const m0 = m[0], m1 = m[1], m2 = m[2];
  const m3 = m[3], m4 = m[4], m5 = m[5];
  const m6 = m[6], m7 = m[7], m8 = m[8];

  m[0] = r00 * m0 + r01 * m3 + r02 * m6;
  m[1] = r00 * m1 + r01 * m4 + r02 * m7;
  m[2] = r00 * m2 + r01 * m5 + r02 * m8;
  m[3] = r10 * m0 + r11 * m3 + r12 * m6;
  m[4] = r10 * m1 + r11 * m4 + r12 * m7;
  m[5] = r10 * m2 + r11 * m5 + r12 * m8;
  m[6] = r20 * m0 + r21 * m3 + r22 * m6;
  m[7] = r20 * m1 + r21 * m4 + r22 * m7;
  m[8] = r20 * m2 + r21 * m5 + r22 * m8;
}

function orthonormalize(m) {
  // Columns: X = (m0, m3, m6), Y = (m1, m4, m7), Z = X x Y
  let x0 = m[0], x1 = m[3], x2 = m[6];
  const xl = Math.hypot(x0, x1, x2) || 1;
  x0 /= xl; x1 /= xl; x2 /= xl;

  let y0 = m[1], y1 = m[4], y2 = m[7];
  const dot = x0 * y0 + x1 * y1 + x2 * y2;
  y0 -= dot * x0; y1 -= dot * x1; y2 -= dot * x2;
  const yl = Math.hypot(y0, y1, y2) || 1;
  y0 /= yl; y1 /= yl; y2 /= yl;

  const z0 = x1 * y2 - x2 * y1;
  const z1 = x2 * y0 - x0 * y2;
  const z2 = x0 * y1 - x1 * y0;

  m[0] = x0; m[3] = x1; m[6] = x2;
  m[1] = y0; m[4] = y1; m[7] = y2;
  m[2] = z0; m[5] = z1; m[8] = z2;
}

/**
 * Draw an exact orthographic projection of a spherical cap { p on unit sphere : p · u >= cosAlpha }
 * onto a clipped ball circle of radius `r` centered at (0, 0).
 */
function drawSphericalCap(ctx, ux, uy, uz, cosAlpha, r, fillStyle) {
  const sinAlpha = Math.sqrt(Math.max(0, 1 - cosAlpha * cosAlpha));
  const h = Math.hypot(ux, uy);

  ctx.fillStyle = fillStyle;
  ctx.beginPath();

  if (h < 1e-4) {
    if (uz <= 0) return; // Entire cap is on back hemisphere
    ctx.arc(0, 0, sinAlpha * r, 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  // Orthonormal basis (e1, e2, u) with e1 in XY-plane
  const e1x = -uy / h;
  const e1y = ux / h;
  const e2x = (-ux * uz) / h;
  const e2y = (-uy * uz) / h;

  const k = -(cosAlpha * uz) / (sinAlpha * h);
  if (k >= 1) return; // Completely hidden on back hemisphere

  if (k <= -1) {
    // Full cap boundary ellipse is visible on the front hemisphere
    const steps = 24;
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

  // Partial cap straddling the limb: trace front boundary arc + silhouette arc
  const phi0 = Math.asin(k);
  const phi1 = Math.PI - phi0;
  const steps = 18;
  let startX = 0, startY = 0, endX = 0, endY = 0;

  for (let i = 0; i <= steps; i++) {
    const phi = phi0 + (i / steps) * (phi1 - phi0);
    const cp = Math.cos(phi);
    const sp = Math.sin(phi);
    const px = (cosAlpha * ux + sinAlpha * (cp * e1x + sp * e2x)) * r;
    const py = (cosAlpha * uy + sinAlpha * (cp * e1y + sp * e2y)) * r;
    if (i === 0) {
      startX = px; startY = py;
      ctx.moveTo(px, py);
    } else {
      ctx.lineTo(px, py);
    }
    if (i === steps) {
      endX = px; endY = py;
    }
  }

  // Connect end -> start along the outer silhouette arc on the side of pole (ux, uy)
  const aEnd = Math.atan2(endY, endX);
  const aStart = Math.atan2(startY, startX);
  const aPole = Math.atan2(uy, ux);

  // Check if moving CCW (aEnd -> aStart decreasing) or CW (increasing) passes aPole
  const normAngle = (a) => ((a % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
  const dCwTotal = normAngle(aStart - aEnd);
  const dCwPole = normAngle(aPole - aEnd);
  const anticlockwise = dCwPole > dCwTotal;

  ctx.arc(0, 0, r + 0.5, aEnd, aStart, anticlockwise);
  ctx.closePath();
  ctx.fill();
}

export class TableRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.themeKey = localStorage.getItem('billiards_theme') || 'emerald';
    if (!FELT_THEMES[this.themeKey]) this.themeKey = 'emerald';

    this.dpr = window.devicePixelRatio || 1;
    this.scale = 1;
    this.offsetX = 0;
    this.offsetY = 0;
    this.portrait = false;

    this._tableCache = null;
    this._tableCacheKey = '';

    // Visual per-ball 3D rotation matrices
    this.ballRots = new Map();
    this.resetBallRotations();

    // Transient visual effects
    this.dropAnims = [];   // { id, x, y, pocketX, pocketY, rot, progress }
    this.particles = [];   // { x, y, vx, vy, life, maxLife, color, size }
    this.strikeAnim = 0;   // 0..1 forward follow-through after shooting
    this.frameCounter = 0;
  }

  setTheme(key) {
    if (!FELT_THEMES[key]) return;
    this.themeKey = key;
    localStorage.setItem('billiards_theme', key);
    this._tableCache = null;
  }

  resetBallRotations() {
    this.ballRots.clear();
    for (let id = 0; id <= 15; id++) {
      this.ballRots.set(id, id === 0 ? makeIdentityRot() : makeRandomInitialRot(id + 3));
    }
  }

  /**
   * Update 3D ball roll orientations from physics velocities & spin.
   */
  updateBallRotations(balls, dt) {
    this.frameCounter++;
    const doOrtho = this.frameCounter % 30 === 0;
    for (const b of balls) {
      if (b.pocketed) continue;
      let rot = this.ballRots.get(b.id);
      if (!rot) {
        rot = makeIdentityRot();
        this.ballRots.set(b.id, rot);
      }

      // Use rolling velocity (rvx, rvy) blended slightly with linear velocity for crisp spin feel
      const effVx = b.rvx * 0.85 + b.vx * 0.15;
      const effVy = b.rvy * 0.85 + b.vy * 0.15;
      const wx = -effVy / R;
      const wy = effVx / R;
      const wz = (b.sz || 0) / (R * 1.15);

      const wMag = Math.hypot(wx, wy, wz);
      if (wMag > 1e-4) {
        rotateMatrixAxis(rot, wx / wMag, wy / wMag, wz / wMag, wMag * dt);
        if (doOrtho) orthonormalize(rot);
      }
    }
  }

  spawnPocketAnimation(ballId, fromX, fromY, pocketX, pocketY) {
    const rot = this.ballRots.get(ballId);
    this.dropAnims.push({
      id: ballId,
      fromX,
      fromY,
      pocketX,
      pocketY,
      rot: rot ? [...rot] : makeIdentityRot(),
      progress: 0,
    });
  }

  spawnHitSparks(x, y, intensity = 0.5, color = 'rgba(255,250,230,0.9)') {
    const count = Math.min(8, Math.max(2, Math.floor(intensity * 7)));
    for (let i = 0; i < count; i++) {
      const a = Math.random() * Math.PI * 2;
      const sp = 35 + Math.random() * 110 * intensity;
      this.particles.push({
        x,
        y,
        vx: Math.cos(a) * sp,
        vy: Math.sin(a) * sp,
        life: 0,
        maxLife: 0.18 + Math.random() * 0.16,
        color,
        size: 1.5 + Math.random() * 1.8,
      });
    }
  }

  spawnChalkPuff(x, y, angle) {
    for (let i = 0; i < 9; i++) {
      const spread = angle + Math.PI + (Math.random() - 0.5) * 1.1;
      const sp = 25 + Math.random() * 75;
      this.particles.push({
        x: x - Math.cos(angle) * R * 0.9,
        y: y - Math.sin(angle) * R * 0.9,
        vx: Math.cos(spread) * sp,
        vy: Math.sin(spread) * sp,
        life: 0,
        maxLife: 0.3 + Math.random() * 0.25,
        color: 'rgba(116, 195, 255, 0.72)',
        size: 2.2 + Math.random() * 2.6,
      });
    }
  }

  triggerStrikeAnim() {
    this.strikeAnim = 1.0;
  }

  updateEffects(dt) {
    if (this.strikeAnim > 0) {
      this.strikeAnim = Math.max(0, this.strikeAnim - dt * 5.5);
    }
    for (let i = this.dropAnims.length - 1; i >= 0; i--) {
      this.dropAnims[i].progress += dt * 3.8;
      if (this.dropAnims[i].progress >= 1) {
        this.dropAnims.splice(i, 1);
      }
    }
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.life += dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vx *= 0.92;
      p.vy *= 0.92;
      if (p.life >= p.maxLife) {
        this.particles.splice(i, 1);
      }
    }
  }

  resize() {
    const parent = this.canvas.parentElement;
    if (!parent) return;
    const rect = parent.getBoundingClientRect();
    const cssW = Math.max(240, Math.floor(rect.width));
    const cssH = Math.max(200, Math.floor(rect.height));
    this.dpr = Math.min(2.5, window.devicePixelRatio || 1);

    if (this.canvas.width !== Math.round(cssW * this.dpr) || this.canvas.height !== Math.round(cssH * this.dpr)) {
      this.canvas.width = Math.round(cssW * this.dpr);
      this.canvas.height = Math.round(cssH * this.dpr);
      this.canvas.style.width = `${cssW}px`;
      this.canvas.style.height = `${cssH}px`;
    }

    // Automatically rotate table 90° vertically on portrait mobile screens so balls are ~2x larger!
    this.portrait = cssH > cssW * 1.12;
    const effW = this.portrait ? WORLD_HEIGHT : WORLD_WIDTH;
    const effH = this.portrait ? WORLD_WIDTH : WORLD_HEIGHT;

    // On compact phone screens, trim outer drop-shadow whitespace so the actual table fills edge-to-edge
    const isCompact = cssW <= 560 || cssH <= 480;
    const trim = isCompact ? 42 : 0;
    const scaleX = cssW / (effW - trim);
    const scaleY = cssH / (effH - trim);
    this.scale = Math.min(scaleX, scaleY);
    this.offsetX = (cssW - effW * this.scale) * 0.5;
    this.offsetY = (cssH - effH * this.scale) * 0.5;
  }

  /**
   * Convert client screen coordinates (e.g. PointerEvent.clientX/Y) to playfield coordinates [0..1000, 0..500].
   */
  screenToPlayfield(clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect();
    const cssX = clientX - rect.left;
    const cssY = clientY - rect.top;
    const rx = (cssX - this.offsetX) / this.scale;
    const ry = (cssY - this.offsetY) / this.scale;
    let worldX = rx;
    let worldY = ry;
    if (this.portrait) {
      // Exact inverse of translate(0, WORLD_WIDTH) + rotate(-PI/2)
      worldX = WORLD_WIDTH - ry;
      worldY = rx;
    }
    return {
      x: worldX - PLAY_ORIGIN_X,
      y: worldY - PLAY_ORIGIN_Y,
    };
  }

  _ensureTableCache() {
    const cacheScale = Math.min(2, Math.max(1, this.scale * this.dpr));
    const key = `${this.themeKey}_${Math.round(cacheScale * 100)}`;
    if (this._tableCache && this._tableCacheKey === key) return;

    const w = Math.ceil(WORLD_WIDTH * cacheScale);
    const h = Math.ceil(WORLD_HEIGHT * cacheScale);
    const off = document.createElement('canvas');
    off.width = w;
    off.height = h;
    const c = off.getContext('2d');
    c.scale(cacheScale, cacheScale);

    this._drawStaticTable(c, FELT_THEMES[this.themeKey]);
    this._tableCache = off;
    this._tableCacheKey = key;
  }

  _drawStaticTable(ctx, theme) {
    const ox = PLAY_ORIGIN_X;
    const oy = PLAY_ORIGIN_Y;
    const W = TABLE.WIDTH;
    const H = TABLE.HEIGHT;

    ctx.save();

    // 1. Deep ambient drop shadow beneath the entire billiards table
    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.78)';
    ctx.shadowBlur = 32;
    ctx.shadowOffsetY = 14;
    this._roundRect(ctx, ox - RAIL, oy - RAIL, W + RAIL * 2, H + RAIL * 2, 34);
    ctx.fillStyle = theme.woodOuter;
    ctx.fill();
    ctx.restore();

    // 2. Outer Walnut / Mahogany Wooden Frame
    this._roundRect(ctx, ox - RAIL, oy - RAIL, W + RAIL * 2, H + RAIL * 2, 34);
    const woodGrad = ctx.createLinearGradient(ox - RAIL, oy - RAIL, ox + W + RAIL, oy + H + RAIL);
    woodGrad.addColorStop(0, theme.woodHighlight);
    woodGrad.addColorStop(0.25, theme.woodMid);
    woodGrad.addColorStop(0.65, theme.woodOuter);
    woodGrad.addColorStop(1, theme.woodMid);
    ctx.fillStyle = woodGrad;
    ctx.fill();

    // Subtle handcrafted wood-grain sheen lines clipped to rail frame
    ctx.save();
    this._roundRect(ctx, ox - RAIL, oy - RAIL, W + RAIL * 2, H + RAIL * 2, 34);
    ctx.clip();
    ctx.strokeStyle = 'rgba(255, 220, 185, 0.045)';
    ctx.lineWidth = 2;
    for (let y = oy - RAIL; y < oy + H + RAIL; y += 7) {
      ctx.beginPath();
      ctx.moveTo(ox - RAIL, y);
      ctx.bezierCurveTo(
        ox + W * 0.33, y + Math.sin(y * 0.09) * 3.5,
        ox + W * 0.66, y - Math.cos(y * 0.07) * 3.5,
        ox + W + RAIL, y
      );
      ctx.stroke();
    }
    // Top specular wood bevel highlight
    this._roundRect(ctx, ox - RAIL + 2, oy - RAIL + 2, W + RAIL * 2 - 4, H + RAIL * 2 - 4, 32);
    ctx.strokeStyle = 'rgba(255, 232, 200, 0.16)';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.restore();

    // 3. Recessed slate bed & baize felt
    const bedPad = 18;
    ctx.save();
    this._roundRect(ctx, ox - bedPad, oy - bedPad, W + bedPad * 2, H + bedPad * 2, 16);
    ctx.clip();

    // Base radial overhead table lamp lighting on the felt
    const feltGrad = ctx.createRadialGradient(
      ox + W * 0.5, oy + H * 0.48, 30,
      ox + W * 0.5, oy + H * 0.5, W * 0.68
    );
    feltGrad.addColorStop(0, theme.feltLight);
    feltGrad.addColorStop(0.58, theme.feltMid);
    feltGrad.addColorStop(1, theme.feltDark);
    ctx.fillStyle = feltGrad;
    ctx.fillRect(ox - bedPad, oy - bedPad, W + bedPad * 2, H + bedPad * 2);

    // Subtle woven baize cloth micro-grain
    ctx.fillStyle = 'rgba(255, 255, 255, 0.018)';
    for (let y = oy - bedPad; y < oy + H + bedPad; y += 4) {
      for (let x = ox - bedPad + ((y & 4) ? 2 : 0); x < ox + W + bedPad; x += 6) {
        ctx.fillRect(x, y, 2, 1);
      }
    }

    // Baize markings: Head string (baulk line), head spot, center spot, foot spot
    ctx.strokeStyle = theme.lineColor;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(ox + TABLE.HEAD_STRING_X, oy + 4);
    ctx.lineTo(ox + TABLE.HEAD_STRING_X, oy + H - 4);
    ctx.stroke();

    // Subtle semicircular D / spot accent
    ctx.fillStyle = theme.lineColor;
    for (const spot of [
      { x: TABLE.HEAD_STRING_X, y: TABLE.CENTER_Y, r: 3.5 },
      { x: TABLE.CENTER_X, y: TABLE.CENTER_Y, r: 3.2 },
      { x: TABLE.FOOT_SPOT_X, y: TABLE.FOOT_SPOT_Y, r: 4.5 },
    ]) {
      ctx.beginPath();
      ctx.arc(ox + spot.x, oy + spot.y, spot.r, 0, Math.PI * 2);
      ctx.fill();
    }
    // Foot spot ring
    ctx.strokeStyle = theme.lineColor;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.arc(ox + TABLE.FOOT_SPOT_X, oy + TABLE.FOOT_SPOT_Y, 8.5, 0, Math.PI * 2);
    ctx.stroke();

    // 4. Cushion rubber noses (6 main rails with angled pocket jaws + drop shadows onto felt)
    const c = TABLE.CORNER_CUT;
    const s = TABLE.SIDE_HALF;
    const d = 19; // cushion thickness from inner nose outward

    const cushions = [
      // Top-left
      [
        [ox + c, oy],
        [ox + W / 2 - s, oy],
        [ox + W / 2 - s - 5, oy - d],
        [ox + c - 13, oy - d],
      ],
      // Top-right
      [
        [ox + W / 2 + s, oy],
        [ox + W - c, oy],
        [ox + W - c + 13, oy - d],
        [ox + W / 2 + s + 5, oy - d],
      ],
      // Bottom-left
      [
        [ox + c, oy + H],
        [ox + W / 2 - s, oy + H],
        [ox + W / 2 - s - 5, oy + H + d],
        [ox + c - 13, oy + H + d],
      ],
      // Bottom-right
      [
        [ox + W / 2 + s, oy + H],
        [ox + W - c, oy + H],
        [ox + W - c + 13, oy + H + d],
        [ox + W / 2 + s + 5, oy + H + d],
      ],
      // Left
      [
        [ox, oy + c],
        [ox, oy + H - c],
        [ox - d, oy + H - c + 13],
        [ox - d, oy + c - 13],
      ],
      // Right
      [
        [ox + W, oy + c],
        [ox + W, oy + H - c],
        [ox + W + d, oy + H - c + 13],
        [ox + W + d, oy + c - 13],
      ],
    ];

    for (const poly of cushions) {
      ctx.save();
      ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
      ctx.shadowBlur = 11;
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = 3;

      ctx.beginPath();
      ctx.moveTo(poly[0][0], poly[0][1]);
      for (let i = 1; i < poly.length; i++) ctx.lineTo(poly[i][0], poly[i][1]);
      ctx.closePath();

      const cg = ctx.createLinearGradient(poly[0][0], poly[0][1], poly[3][0], poly[3][1]);
      cg.addColorStop(0, theme.cushionLight);
      cg.addColorStop(1, theme.cushionDark);
      ctx.fillStyle = cg;
      ctx.fill();

      // Subtle inner cushion edge highlight
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
      ctx.lineWidth = 1.2;
      ctx.stroke();
      ctx.restore();
    }

    ctx.restore(); // end felt clip

    // 5. Inner wooden lip around cushions
    ctx.strokeStyle = 'rgba(15, 8, 4, 0.65)';
    ctx.lineWidth = 3;
    this._roundRect(ctx, ox - 18, oy - 18, W + 36, H + 36, 16);
    ctx.stroke();

    // 6. Brushed Brass Pocket Corner & Side Plates
    this._drawBrassPlates(ctx, theme, ox, oy, W, H);

    // 7. 6 Recessed Dark Pocket Wells
    for (const p of POCKETS) {
      const px = ox + p.x;
      const py = oy + p.y;
      const pr = p.visualRadius;

      // Leather rim bezel
      ctx.beginPath();
      ctx.arc(px, py, pr + 4.5, 0, Math.PI * 2);
      const rimGrad = ctx.createRadialGradient(px, py, pr - 2, px, py, pr + 5);
      rimGrad.addColorStop(0, '#07080a');
      rimGrad.addColorStop(0.65, '#2b1b12');
      rimGrad.addColorStop(1, 'rgba(0,0,0,0.4)');
      ctx.fillStyle = rimGrad;
      ctx.fill();

      // Deep dark pocket hole
      ctx.beginPath();
      ctx.arc(px, py, pr, 0, Math.PI * 2);
      const holeGrad = ctx.createRadialGradient(px - 3, py - 3, 2, px, py, pr);
      holeGrad.addColorStop(0, '#020304');
      holeGrad.addColorStop(0.75, '#090b0f');
      holeGrad.addColorStop(1, '#1c1816');
      ctx.fillStyle = holeGrad;
      ctx.fill();
    }

    // 8. 18 Ivory / Brass Diamond Rail Sights
    const railMidOffset = RAIL * 0.58;
    const drawDiamond = (dx, dy) => {
      ctx.save();
      ctx.translate(dx, dy);
      ctx.beginPath();
      ctx.moveTo(0, -4.2);
      ctx.lineTo(3.2, 0);
      ctx.lineTo(0, 4.2);
      ctx.lineTo(-3.2, 0);
      ctx.closePath();
      ctx.fillStyle = theme.brassLight;
      ctx.fill();
      ctx.strokeStyle = 'rgba(0,0,0,0.4)';
      ctx.lineWidth = 0.8;
      ctx.stroke();
      ctx.restore();
    };

    for (let i = 1; i <= 7; i++) {
      if (i === 4) continue; // center pocket
      const x = ox + (W * i) / 8;
      drawDiamond(x, oy - railMidOffset);
      drawDiamond(x, oy + H + railMidOffset);
    }
    for (let i = 1; i <= 3; i++) {
      const y = oy + (H * i) / 4;
      drawDiamond(ox - railMidOffset, y);
      drawDiamond(ox + W + railMidOffset, y);
    }

    ctx.restore();
  }

  _drawBrassPlates(ctx, theme, ox, oy, W, H) {
    const makeBrass = (x0, y0, x1, y1) => {
      const g = ctx.createLinearGradient(x0, y0, x1, y1);
      g.addColorStop(0, theme.brassLight);
      g.addColorStop(0.5, theme.brassMid);
      g.addColorStop(1, theme.brassDark);
      return g;
    };

    // 4 Corner brass castings
    const corners = [
      { cx: ox - RAIL, cy: oy - RAIL, sx: 1, sy: 1 },
      { cx: ox + W + RAIL, cy: oy - RAIL, sx: -1, sy: 1 },
      { cx: ox - RAIL, cy: oy + H + RAIL, sx: 1, sy: -1 },
      { cx: ox + W + RAIL, cy: oy + H + RAIL, sx: -1, sy: -1 },
    ];
    for (const cn of corners) {
      ctx.save();
      ctx.translate(cn.cx, cn.cy);
      ctx.scale(cn.sx, cn.sy);
      ctx.beginPath();
      ctx.moveTo(0, 34);
      ctx.quadraticCurveTo(0, 0, 34, 0);
      ctx.lineTo(86, 0);
      ctx.lineTo(86, 16);
      ctx.quadraticCurveTo(22, 16, 16, 86);
      ctx.lineTo(0, 86);
      ctx.closePath();
      ctx.fillStyle = makeBrass(0, 0, 85, 85);
      ctx.fill();
      ctx.strokeStyle = 'rgba(0,0,0,0.35)';
      ctx.lineWidth = 1.2;
      ctx.stroke();
      ctx.restore();
    }

    // 2 Side pocket brass plates
    for (const sy of [oy - RAIL, oy + H + RAIL - 16]) {
      ctx.save();
      this._roundRect(ctx, ox + W / 2 - 40, sy, 80, 16, 6);
      ctx.fillStyle = makeBrass(ox + W / 2 - 40, sy, ox + W / 2 + 40, sy + 16);
      ctx.fill();
      ctx.strokeStyle = 'rgba(0,0,0,0.32)';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.restore();
    }
  }

  _roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  /**
   * Render one complete frame of the billiards table, balls, effects, cue stick & overlays.
   */
  render(scene) {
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
    this._ensureTableCache();

    const ctx = this.ctx;
    ctx.save();
    ctx.scale(this.dpr, this.dpr);
    ctx.clearRect(0, 0, this.canvas.width / this.dpr, this.canvas.height / this.dpr);

    // Transform into world coordinate space (automatically rotated -90° on portrait mobile!)
    ctx.translate(this.offsetX, this.offsetY);
    ctx.scale(this.scale, this.scale);
    if (this.portrait) {
      ctx.translate(0, WORLD_WIDTH);
      ctx.rotate(-Math.PI / 2);
    }

    // 1. Cached static table
    if (this._tableCache) {
      ctx.drawImage(this._tableCache, 0, 0, WORLD_WIDTH, WORLD_HEIGHT);
    }

    // Shift into playfield interior [0..1000, 0..500]
    ctx.save();
    ctx.translate(PLAY_ORIGIN_X, PLAY_ORIGIN_Y);

    // 2. Ball-in-Hand valid placement zone highlight
    if (canControl && !simulating && gameState?.ballInHand && isPlacingBall) {
      this._drawBallInHandZone(ctx, gameState.kitchenOnly);
    }

    // 3. Pocket drop animations (under active balls)
    for (const anim of this.dropAnims) {
      const t = Math.min(1, anim.progress);
      const ease = t * t;
      const bx = anim.fromX + (anim.pocketX - anim.fromX) * ease;
      const by = anim.fromY + (anim.pocketY - anim.fromY) * ease;
      const scale = Math.max(0.25, 1 - ease * 0.65);
      ctx.save();
      ctx.globalAlpha = Math.max(0, 1 - ease * 1.05);
      this._drawBall3D(ctx, anim.id, bx, by, R * scale, anim.rot, false);
      ctx.restore();
    }

    // 4. Subtle legal-target pulse rings (only when aiming & your turn)
    if (canControl && !simulating && !isPlacingBall && legalTargets && legalTargets.length > 0 && legalTargets.length <= 8) {
      const pulse = 0.5 + 0.5 * Math.sin(performance.now() * 0.0045);
      for (const b of balls) {
        if (b.pocketed || !legalTargets.includes(b.id)) continue;
        ctx.save();
        ctx.beginPath();
        ctx.arc(b.x, b.y, R + 3.2 + pulse * 1.4, 0, Math.PI * 2);
        ctx.strokeStyle = b.id === 8 || b.id === 9
          ? `rgba(255, 214, 102, ${0.32 + pulse * 0.28})`
          : `rgba(255, 255, 255, ${0.16 + pulse * 0.16})`;
        ctx.lineWidth = 1.6;
        ctx.stroke();
        ctx.restore();
      }
    }

    // 5. Active balls (shadows first, then 3D spheres for clean overlap)
    for (const b of balls) {
      if (b.pocketed) continue;
      if (isPlacingBall && canControl && b.id === 0) continue; // drawn as placement preview
      this._drawBallShadow(ctx, b.x, b.y, R);
    }
    for (const b of balls) {
      if (b.pocketed) continue;
      if (isPlacingBall && canControl && b.id === 0) continue;
      const rot = this.ballRots.get(b.id) || makeIdentityRot();
      this._drawBall3D(ctx, b.id, b.x, b.y, R, rot, false);
    }

    // 6. Ball-in-Hand ghost preview under cursor
    if (canControl && !simulating && gameState?.ballInHand && isPlacingBall && cuePreviewPos) {
      const valid = isValidCuePlacement(balls, cuePreviewPos.x, cuePreviewPos.y, gameState.kitchenOnly);
      ctx.save();
      ctx.globalAlpha = 0.92;
      this._drawBall3D(ctx, 0, cuePreviewPos.x, cuePreviewPos.y, R, this.ballRots.get(0) || makeIdentityRot(), false);
      ctx.beginPath();
      ctx.arc(cuePreviewPos.x, cuePreviewPos.y, R + 5, 0, Math.PI * 2);
      ctx.strokeStyle = valid ? '#4ade80' : '#f87171';
      ctx.lineWidth = 2.5;
      ctx.setLineDash([5, 4]);
      ctx.stroke();
      ctx.restore();
    }

    // 7. Particles (chalk dust & collision sparks)
    for (const p of this.particles) {
      const alpha = Math.max(0, 1 - p.life / p.maxLife);
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.size * (0.5 + 0.5 * alpha), 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // 8. Aiming Guide & Cue Stick (local player or remote opponent)
    const cueBall = balls.find((b) => b.id === 0);
    if (cueBall && !cueBall.pocketed && !isPlacingBall) {
      if (canControl && (!simulating || this.strikeAnim > 0)) {
        if (!simulating && showAimGuide) {
          this._drawAimGuide(ctx, balls, aim.angle, legalTargets, false);
        }
        const pullback = simulating ? -this.strikeAnim * 18 : aim.power * 96;
        this._drawCueStick(ctx, cueBall.x, cueBall.y, aim.angle, pullback, aim.locked, false);
      } else if (!canControl && !simulating && remoteAim && remoteAim.visible) {
        if (showAimGuide) {
          this._drawAimGuide(ctx, balls, remoteAim.angle, null, true);
        }
        this._drawCueStick(ctx, cueBall.x, cueBall.y, remoteAim.angle, remoteAim.power * 96, false, true);
      }
    }

    ctx.restore(); // end playfield transform
    ctx.restore(); // end DPR transform
  }

  _drawBallInHandZone(ctx, kitchenOnly) {
    const x = R + 2;
    const y = R + 2;
    const w = (kitchenOnly ? TABLE.HEAD_STRING_X : TABLE.WIDTH - R - 2) - x;
    const h = TABLE.HEIGHT - R * 2 - 4;
    const pulse = 0.5 + 0.5 * Math.sin(performance.now() * 0.004);

    ctx.save();
    ctx.fillStyle = `rgba(74, 222, 128, ${0.06 + pulse * 0.04})`;
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = `rgba(134, 239, 172, ${0.42 + pulse * 0.22})`;
    ctx.lineWidth = 2;
    ctx.setLineDash([8, 6]);
    ctx.strokeRect(x, y, w, h);

    ctx.font = '600 15px system-ui, -apple-system, sans-serif';
    ctx.fillStyle = 'rgba(220, 252, 231, 0.9)';
    ctx.textAlign = 'center';
    const label = kitchenOnly ? '开球区：拖动/点击放置白球' : '自由球：拖动/点击放置白球';
    if (this.portrait) {
      ctx.save();
      ctx.translate(x + w * 0.5, y + h * 0.5);
      ctx.rotate(Math.PI / 2);
      ctx.fillText(label, 0, 5);
      ctx.restore();
    } else {
      ctx.fillText(label, x + w * 0.5, y + 24);
    }
    ctx.restore();
  }

  _drawBallShadow(ctx, x, y, r) {
    // Directional shadow cast away from overhead center lamp
    const dx = (x - TABLE.CENTER_X) * 0.012;
    const dy = (y - TABLE.CENTER_Y) * 0.012 + 3.2;
    ctx.save();
    ctx.beginPath();
    ctx.ellipse(x + dx + 1.5, y + dy, r * 1.04, r * 0.96, 0, 0, Math.PI * 2);
    const sg = ctx.createRadialGradient(x + dx + 1.5, y + dy, r * 0.25, x + dx + 1.5, y + dy, r * 1.15);
    sg.addColorStop(0, 'rgba(0, 0, 0, 0.52)');
    sg.addColorStop(0.7, 'rgba(0, 0, 0, 0.25)');
    sg.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = sg;
    ctx.fill();
    ctx.restore();
  }

  _drawBall3D(ctx, id, x, y, r, rot) {
    const def = BALL_DEFS[id] || BALL_DEFS[0];

    ctx.save();
    ctx.translate(x, y);

    // Clip to sphere silhouette
    ctx.save();
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.clip();

    // Base fill
    ctx.fillStyle = def.color;
    ctx.fillRect(-r - 1, -r - 1, r * 2 + 2, r * 2 + 2);

    // Local basis axes in world space (columns of rot):
    // X = (rot[0], rot[3], rot[6])
    // Y = (rot[1], rot[4], rot[7]) -> stripe poles!
    // Z = (rot[2], rot[5], rot[8]) -> number medallion poles!
    const xx = rot[0], xy = rot[3], xz = rot[6];
    const yx = rot[1], yy = rot[4], yz = rot[7];
    const zx = rot[2], zy = rot[5], zz = rot[8];

    if (id === 0) {
      // Pro Cup Cue Ball: 6 crimson spin training spots at +-X, +-Y, +-Z!
      const spots = [
        [xx, xy, xz], [-xx, -xy, -xz],
        [yx, yy, yz], [-yx, -yy, -yz],
        [zx, zy, zz], [-zx, -zy, -zz],
      ];
      for (const [sx, sy, sz] of spots) {
        if (sz > -0.15) {
          drawSphericalCap(ctx, sx, sy, sz, 0.978, r, '#c82333');
        }
      }
    } else {
      // Striped balls (9-15): two ivory white spherical polar caps at +-Y
      if (def.stripe) {
        drawSphericalCap(ctx, yx, yy, yz, 0.58, r, '#f7f3e8');
        drawSphericalCap(ctx, -yx, -yy, -yz, 0.58, r, '#f7f3e8');
      }

      // White number medallions at +-Z (front-facing pole only)
      const sign = zz >= 0 ? 1 : -1;
      const mz = zz * sign;
      if (mz > 0.05) {
        const mx = zx * sign;
        const my = zy * sign;
        drawSphericalCap(ctx, mx, my, mz, 0.895, r, '#faf7f0');

        // Draw foreshortened number aligned with ball's local X & Y tangent plane
        if (mz > 0.24) {
          ctx.save();
          // Tangent basis at pole (sign * Z): local right = sign * X, local down = Y
          const tx0 = xx * sign, ty0 = xy * sign;
          const tx1 = yx, ty1 = yy;
          ctx.transform(tx0, ty0, tx1, ty1, mx * r * 0.96, my * r * 0.96);
          ctx.fillStyle = '#111317';
          ctx.font = `800 ${id >= 10 ? r * 0.62 : r * 0.72}px system-ui, -apple-system, sans-serif`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(def.label, 0, 0.4);
          // Underline 6 and 9 so they are unmistakably distinguishable while rolling!
          if (id === 6 || id === 9) {
            ctx.fillRect(-r * 0.2, r * 0.28, r * 0.4, 1.3);
          }
          ctx.restore();
        }
      }
    }

    // 3D Spherical shading overlay (ambient occlusion + rim shadow)
    const shadeGrad = ctx.createRadialGradient(-r * 0.32, -r * 0.34, r * 0.12, 0, 0, r * 1.08);
    shadeGrad.addColorStop(0, 'rgba(255, 255, 255, 0.20)');
    shadeGrad.addColorStop(0.38, 'rgba(255, 255, 255, 0.0)');
    shadeGrad.addColorStop(0.75, 'rgba(0, 0, 0, 0.18)');
    shadeGrad.addColorStop(1, 'rgba(0, 0, 0, 0.46)');
    ctx.fillStyle = shadeGrad;
    ctx.fillRect(-r - 1, -r - 1, r * 2 + 2, r * 2 + 2);

    // Crisp phenolic glossy specular highlight
    ctx.beginPath();
    ctx.ellipse(-r * 0.33, -r * 0.35, r * 0.28, r * 0.17, -Math.PI * 0.22, 0, Math.PI * 2);
    const specGrad = ctx.createRadialGradient(-r * 0.35, -r * 0.37, 0.5, -r * 0.33, -r * 0.35, r * 0.3);
    specGrad.addColorStop(0, 'rgba(255, 255, 255, 0.85)');
    specGrad.addColorStop(0.6, 'rgba(255, 255, 255, 0.28)');
    specGrad.addColorStop(1, 'rgba(255, 255, 255, 0)');
    ctx.fillStyle = specGrad;
    ctx.fill();

    ctx.restore(); // end ball clip

    // Subtle crisp dark edge anti-alias ring
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.24)';
    ctx.lineWidth = 0.9;
    ctx.stroke();

    ctx.restore();
  }

  _drawAimGuide(ctx, balls, angle, legalTargets, isRemote) {
    const preview = computeAimPreview(balls, angle);
    if (!preview) return;

    const hitLegal =
      preview.hitBallId === null ||
      !legalTargets ||
      legalTargets.length === 0 ||
      legalTargets.includes(preview.hitBallId);

    const primaryColor = isRemote
      ? 'rgba(251, 191, 36, 0.48)'
      : hitLegal
        ? 'rgba(255, 255, 255, 0.78)'
        : 'rgba(248, 113, 113, 0.82)';

    ctx.save();

    // Main cue trajectory dotted line
    ctx.beginPath();
    ctx.moveTo(preview.startX, preview.startY);
    ctx.lineTo(preview.ghostX, preview.ghostY);
    ctx.strokeStyle = primaryColor;
    ctx.lineWidth = isRemote ? 1.5 : 1.8;
    ctx.setLineDash([6, 6]);
    ctx.stroke();

    // Ghost ball impact circle
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.arc(preview.ghostX, preview.ghostY, R, 0, Math.PI * 2);
    ctx.strokeStyle = primaryColor;
    ctx.lineWidth = 1.6;
    ctx.stroke();
    ctx.fillStyle = hitLegal ? 'rgba(255,255,255,0.08)' : 'rgba(248,113,113,0.14)';
    ctx.fill();

    // Illegal target X indicator so player avoids accidental fouls!
    if (!isRemote && preview.hitBallId !== null && !hitLegal) {
      const s = 5.5;
      ctx.beginPath();
      ctx.moveTo(preview.ghostX - s, preview.ghostY - s);
      ctx.lineTo(preview.ghostX + s, preview.ghostY + s);
      ctx.moveTo(preview.ghostX + s, preview.ghostY - s);
      ctx.lineTo(preview.ghostX - s, preview.ghostY + s);
      ctx.strokeStyle = '#f87171';
      ctx.lineWidth = 2.2;
      ctx.stroke();
    }

    // Object ball projected travel vector (short tapered skill guide)
    if (preview.targetLine) {
      const tl = preview.targetLine;
      const grad = ctx.createLinearGradient(tl.x1, tl.y1, tl.x2, tl.y2);
      if (isRemote) {
        grad.addColorStop(0, 'rgba(251, 191, 36, 0.55)');
        grad.addColorStop(1, 'rgba(251, 191, 36, 0.05)');
      } else if (hitLegal) {
        grad.addColorStop(0, 'rgba(134, 239, 172, 0.92)');
        grad.addColorStop(1, 'rgba(134, 239, 172, 0.08)');
      } else {
        grad.addColorStop(0, 'rgba(248, 113, 113, 0.78)');
        grad.addColorStop(1, 'rgba(248, 113, 113, 0.08)');
      }
      ctx.beginPath();
      ctx.moveTo(tl.x1, tl.y1);
      ctx.lineTo(tl.x2, tl.y2);
      ctx.strokeStyle = grad;
      ctx.lineWidth = 2.2;
      ctx.stroke();
    }

    // Cue ball tangent deflection preview line (short tapered guide)
    if (preview.deflectLine) {
      const dl = preview.deflectLine;
      const dGrad = ctx.createLinearGradient(dl.x1, dl.y1, dl.x2, dl.y2);
      dGrad.addColorStop(0, isRemote ? 'rgba(251, 191, 36, 0.35)' : 'rgba(255, 255, 255, 0.5)');
      dGrad.addColorStop(1, 'rgba(255, 255, 255, 0.04)');
      ctx.beginPath();
      ctx.moveTo(dl.x1, dl.y1);
      ctx.lineTo(dl.x2, dl.y2);
      ctx.strokeStyle = dGrad;
      ctx.lineWidth = 1.4;
      ctx.setLineDash([4, 4]);
      ctx.stroke();
    }

    ctx.restore();
  }

  _drawCueStick(ctx, cueX, cueY, angle, pullbackPx, locked, isRemote) {
    const tipDist = R + 12 + Math.max(-6, pullbackPx);
    const cueLen = 365;

    ctx.save();
    ctx.translate(cueX, cueY);
    // Point stick backward along opposite of shot direction
    ctx.rotate(angle + Math.PI);
    if (isRemote) ctx.globalAlpha = 0.78;

    // Soft cast shadow beneath cue stick
    ctx.save();
    ctx.translate(4, 9);
    ctx.beginPath();
    ctx.moveTo(tipDist, -3);
    ctx.lineTo(tipDist + cueLen, -6.5);
    ctx.lineTo(tipDist + cueLen, 6.5);
    ctx.lineTo(tipDist, 3);
    ctx.closePath();
    ctx.fillStyle = 'rgba(0, 0, 0, 0.38)';
    ctx.fill();
    ctx.restore();

    // Tapered cue geometry helper
    const drawSegment = (x0, x1, w0, w1, fill) => {
      ctx.beginPath();
      ctx.moveTo(x0, -w0);
      ctx.lineTo(x1, -w1);
      ctx.lineTo(x1, w1);
      ctx.lineTo(x0, w0);
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
    };

    const t0 = tipDist;
    // 1. Blue chalked leather tip
    drawSegment(t0, t0 + 6, 2.7, 3.0, '#2e7ac7');
    // 2. Ivory ferrule
    drawSegment(t0 + 6, t0 + 16, 3.0, 3.3, '#f3efe6');

    // 3. Maple shaft
    const shaftGrad = ctx.createLinearGradient(0, -5, 0, 5);
    shaftGrad.addColorStop(0, '#f3d9ae');
    shaftGrad.addColorStop(0.45, '#e2be84');
    shaftGrad.addColorStop(1, '#b6894c');
    drawSegment(t0 + 16, t0 + 185, 3.3, 4.9, shaftGrad);

    // 4. Brass joint collar
    drawSegment(t0 + 185, t0 + 195, 4.9, 5.1, '#d8b25a');

    // 5. Ebony / Rosewood forearm (gold tint for remote opponent cue to tell them apart!)
    const buttGrad = ctx.createLinearGradient(0, -7, 0, 7);
    if (isRemote) {
      buttGrad.addColorStop(0, '#573620');
      buttGrad.addColorStop(0.5, '#3b2011');
      buttGrad.addColorStop(1, '#1e0f07');
    } else {
      buttGrad.addColorStop(0, '#444b57');
      buttGrad.addColorStop(0.45, '#1d222b');
      buttGrad.addColorStop(1, '#0d1015');
    }
    drawSegment(t0 + 195, t0 + 250, 5.1, 5.8, buttGrad);

    // 6. Linen grip wrap
    drawSegment(t0 + 250, t0 + 335, 5.8, 6.5, isRemote ? '#261710' : '#13171d');
    // Subtle decorative brass rings
    drawSegment(t0 + 247, t0 + 251, 5.7, 5.8, '#d4af55');
    drawSegment(t0 + 334, t0 + 338, 6.5, 6.6, '#d4af55');

    // 7. Butt sleeve & rubber bumper
    drawSegment(t0 + 338, t0 + cueLen - 6, 6.6, 7.0, buttGrad);
    drawSegment(t0 + cueLen - 6, t0 + cueLen, 6.8, 5.5, '#111114');

    // Specular highlight along top edge of cue stick
    ctx.beginPath();
    ctx.moveTo(t0 + 16, -2.0);
    ctx.lineTo(t0 + cueLen - 8, -4.2);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.25)';
    ctx.lineWidth = 1.2;
    ctx.stroke();

    // Subtle Aim-Locked indicator glow near ferrule
    if (locked && !isRemote) {
      ctx.beginPath();
      ctx.arc(t0 + 8, 0, 8, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(96, 165, 250, 0.75)';
      ctx.lineWidth = 1.8;
      ctx.stroke();
    }

    ctx.restore();
  }
}
