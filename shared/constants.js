/**
 * Shared regulation billiards table geometry, ball definitions, and physics constants.
 * Used identically by both the authoritative Node.js server and browser clients.
 */

export const TABLE = Object.freeze({
  WIDTH: 1000,
  HEIGHT: 500,
  RAIL_THICKNESS: 64,
  HEAD_STRING_X: 250,
  FOOT_SPOT_X: 750,
  FOOT_SPOT_Y: 250,
  CENTER_X: 500,
  CENTER_Y: 250,
  BALL_RADIUS: 14.5,
  CORNER_CUT: 46,
  SIDE_HALF: 32,
  POCKET_DROP_CORNER: 28,
  POCKET_DROP_SIDE: 24.5,
  JAW_DEPTH: 40,
});

// 6 pockets: TL, TM, TR, BL, BM, BR
export const POCKETS = Object.freeze([
  { id: 0, name: 'TL', x: -3, y: -3, radius: TABLE.POCKET_DROP_CORNER, visualRadius: 29, corner: true },
  { id: 1, name: 'TM', x: 500, y: -14, radius: TABLE.POCKET_DROP_SIDE, visualRadius: 27, corner: false },
  { id: 2, name: 'TR', x: 1003, y: -3, radius: TABLE.POCKET_DROP_CORNER, visualRadius: 29, corner: true },
  { id: 3, name: 'BL', x: -3, y: 503, radius: TABLE.POCKET_DROP_CORNER, visualRadius: 29, corner: true },
  { id: 4, name: 'BM', x: 500, y: 514, radius: TABLE.POCKET_DROP_SIDE, visualRadius: 27, corner: false },
  { id: 5, name: 'BR', x: 1003, y: 503, radius: TABLE.POCKET_DROP_CORNER, visualRadius: 29, corner: true },
]);

/**
 * Cushion rail segments and angled pocket jaw facings.
 * Every segment has endpoints (x1, y1) -> (x2, y2).
 * Colliding a circle against line segments automatically produces smooth circular
 * jaw knuckles at every rail corner!
 */
function buildCushionSegments() {
  const W = TABLE.WIDTH;
  const H = TABLE.HEIGHT;
  const c = TABLE.CORNER_CUT;
  const s = TABLE.SIDE_HALF;
  const d = TABLE.JAW_DEPTH;
  // Angle outward for corner jaws (~45 deg) and side jaws (~18 deg)
  const cf = d * 0.72;
  const sf = d * 0.34;
  const segs = [
    // Main 6 cushion rails
    { x1: c, y1: 0, x2: W / 2 - s, y2: 0, isMain: true },
    { x1: W / 2 + s, y1: 0, x2: W - c, y2: 0, isMain: true },
    { x1: c, y1: H, x2: W / 2 - s, y2: H, isMain: true },
    { x1: W / 2 + s, y1: H, x2: W - c, y2: H, isMain: true },
    { x1: 0, y1: c, x2: 0, y2: H - c, isMain: true },
    { x1: W, y1: c, x2: W, y2: H - c, isMain: true },

    // Top-left corner jaw facings
    { x1: c, y1: 0, x2: c - cf, y2: -cf, isMain: false },
    { x1: 0, y1: c, x2: -cf, y2: c - cf, isMain: false },
    // Top-middle side jaw facings
    { x1: W / 2 - s, y1: 0, x2: W / 2 - s + sf * 0.35, y2: -d, isMain: false },
    { x1: W / 2 + s, y1: 0, x2: W / 2 + s - sf * 0.35, y2: -d, isMain: false },
    // Top-right corner jaw facings
    { x1: W - c, y1: 0, x2: W - c + cf, y2: -cf, isMain: false },
    { x1: W, y1: c, x2: W + cf, y2: c - cf, isMain: false },
    // Bottom-left corner jaw facings
    { x1: c, y1: H, x2: c - cf, y2: H + cf, isMain: false },
    { x1: 0, y1: H - c, x2: -cf, y2: H - c + cf, isMain: false },
    // Bottom-middle side jaw facings
    { x1: W / 2 - s, y1: H, x2: W / 2 - s + sf * 0.35, y2: H + d, isMain: false },
    { x1: W / 2 + s, y1: H, x2: W / 2 + s - sf * 0.35, y2: H + d, isMain: false },
    // Bottom-right corner jaw facings
    { x1: W - c, y1: H, x2: W - c + cf, y2: H + cf, isMain: false },
    { x1: W, y1: H - c, x2: W + cf, y2: H - c + cf, isMain: false },
  ];

  return Object.freeze(segs.map((seg) => {
    const dx = seg.x2 - seg.x1;
    const dy = seg.y2 - seg.y1;
    const len = Math.hypot(dx, dy);
    return Object.freeze({
      ...seg,
      dx,
      dy,
      len,
      lenSq: dx * dx + dy * dy,
    });
  }));
}

export const CUSHION_SEGMENTS = buildCushionSegments();

export const PHYSICS = Object.freeze({
  FIXED_DT: 1 / 300,        // 300 Hz sub-stepped simulation (zero tunneling even at 1.4x break)
  MAX_SUBSTEPS_PER_SHOT: 300 * 24, // Up to 24 seconds safety cap
  MAX_SHOT_SPEED: 1800,     // Playfield units / sec (raised crisp base break speed)
  MIN_SHOT_SPEED: 45,       // Gentle touch shot
  MIN_POWER_BOOST: 0.7,     // Minimum adjustable power cap multiplier
  MAX_POWER_BOOST: 1.4,     // Maximum adjustable power cap multiplier (up to 2520 u/s)
  BALL_RESTITUTION: 0.945,  // Phenolic resin ball-ball elasticity
  RAIL_RESTITUTION: 0.80,   // K66 cushion rubber rebound
  SLIDE_DECEL: 185,         // Sliding friction acceleration (mu_s * g)
  ROLL_DECEL: 88,           // Rolling cloth drag (mu_r * g)
  SPIN_Z_DECAY: 1.55,       // Side-spin decay rate (1/s)
  RAIL_ENGLISH_FACTOR: 0.42,// Tangential velocity impulse from sidespin on rail
  SWERVE_FACTOR: 0.08,      // Subtle swerve from sidespin during slide
  STOP_SPEED: 2.6,          // Snap-to-rest linear velocity threshold
  STOP_SPIN: 3.0,           // Snap-to-rest rolling slip threshold
  COLLISION_ITERS: 4,       // Iterative solver passes for tight racks
});

// Classic Aramith tournament ball palette
export const BALL_DEFS = Object.freeze([
  { id: 0,  color: '#f8f5ec', stripe: false, label: '',   group: 'cue' },
  { id: 1,  color: '#f2c12e', stripe: false, label: '1',  group: 'solids' },
  { id: 2,  color: '#1b5bb5', stripe: false, label: '2',  group: 'solids' },
  { id: 3,  color: '#d93226', stripe: false, label: '3',  group: 'solids' },
  { id: 4,  color: '#5b2c91', stripe: false, label: '4',  group: 'solids' },
  { id: 5,  color: '#ee6c1e', stripe: false, label: '5',  group: 'solids' },
  { id: 6,  color: '#177542', stripe: false, label: '6',  group: 'solids' },
  { id: 7,  color: '#801c26', stripe: false, label: '7',  group: 'solids' },
  { id: 8,  color: '#191b1f', stripe: false, label: '8',  group: 'eight' },
  { id: 9,  color: '#f2c12e', stripe: true,  label: '9',  group: 'stripes' },
  { id: 10, color: '#1b5bb5', stripe: true,  label: '10', group: 'stripes' },
  { id: 11, color: '#d93226', stripe: true,  label: '11', group: 'stripes' },
  { id: 12, color: '#5b2c91', stripe: true,  label: '12', group: 'stripes' },
  { id: 13, color: '#ee6c1e', stripe: true,  label: '13', group: 'stripes' },
  { id: 14, color: '#177542', stripe: true,  label: '14', group: 'stripes' },
  { id: 15, color: '#801c26', stripe: true,  label: '15', group: 'stripes' },
]);

export const GAME_MODES = Object.freeze({
  EIGHT_BALL: '8ball',
  NINE_BALL: '9ball',
  PRACTICE: 'practice',
});
