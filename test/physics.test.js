import test from 'node:test';
import assert from 'node:assert/strict';

import { GAME_MODES, POCKETS, TABLE } from '../shared/constants.js';
import {
  createBall,
  createRack,
  isValidCuePlacement,
  simulateShot,
} from '../shared/physics.js';

const R = TABLE.BALL_RADIUS;

test('8-ball and 9-ball racks have exact ball counts and zero overlaps', () => {
  const rack8 = createRack(GAME_MODES.EIGHT_BALL);
  assert.equal(rack8.length, 16);
  for (let i = 0; i < rack8.length; i++) {
    for (let j = i + 1; j < rack8.length; j++) {
      const dist = Math.hypot(rack8[i].x - rack8[j].x, rack8[i].y - rack8[j].y);
      assert.ok(dist >= R * 2 - 0.01, `Balls ${rack8[i].id} and ${rack8[j].id} overlap (${dist})`);
    }
  }

  const rack9 = createRack(GAME_MODES.NINE_BALL);
  assert.equal(rack9.length, 10);
  const ids9 = rack9.map((b) => b.id).sort((a, b) => a - b);
  assert.deepEqual(ids9, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test('physics simulation is 100% deterministic across repeated runs', () => {
  const rack = createRack(GAME_MODES.EIGHT_BALL);
  const shot = { angle: 0.015, power: 0.95, spinX: 0.2, spinY: 0.3 };
  const run1 = simulateShot(rack, shot, true);
  const run2 = simulateShot(rack, shot, true);

  assert.equal(run1.ticks, run2.ticks);
  assert.equal(run1.events.length, run2.events.length);
  for (let i = 0; i < run1.balls.length; i++) {
    assert.equal(run1.balls[i].x, run2.balls[i].x);
    assert.equal(run1.balls[i].y, run2.balls[i].y);
    assert.equal(run1.balls[i].pocketed, run2.balls[i].pocketed);
  }
});

test('direct straight shots sink cleanly into all 6 pockets', () => {
  for (const pocket of POCKETS) {
    const startX = TABLE.CENTER_X;
    const startY = TABLE.CENTER_Y;
    // Place target ball halfway toward pocket
    const tx = startX + (pocket.x - startX) * 0.65;
    const ty = startY + (pocket.y - startY) * 0.65;
    const angle = Math.atan2(ty - startY, tx - startX);

    const balls = [
      createBall(0, startX, startY),
      createBall(1, tx, ty),
    ];

    const res = simulateShot(balls, { angle, power: 0.55, spinX: 0, spinY: 0 }, true);
    const b1 = res.balls.find((b) => b.id === 1);
    assert.equal(b1.pocketed, true, `Expected ball 1 to drop into pocket ${pocket.name}`);
  }
});

test('follow (topspin), stun (center), and draw (backspin) produce distinct cue ball paths', () => {
  const setup = () => [
    createBall(0, 300, 250),
    createBall(1, 500, 250),
  ];

  const followRes = simulateShot(setup(), { angle: 0, power: 0.42, spinX: 0, spinY: 0.8 });
  const stunRes = simulateShot(setup(), { angle: 0, power: 0.42, spinX: 0, spinY: 0 });
  const drawRes = simulateShot(setup(), { angle: 0, power: 0.42, spinX: 0, spinY: -0.8 });

  const cueFollowX = followRes.balls[0].x;
  const cueStunX = stunRes.balls[0].x;
  const cueDrawX = drawRes.balls[0].x;

  // Impact point is x ~ 471 (500 - 2*R)
  assert.ok(cueFollowX > cueStunX + 60, `Follow (${cueFollowX}) should roll well past stun (${cueStunX})`);
  assert.ok(cueDrawX < cueStunX - 60, `Draw (${cueDrawX}) should pull well behind stun (${cueStunX})`);
});

test('ball rolling parallel along top rail passes middle pocket without falling in prematurely', () => {
  const balls = [createBall(0, 260, R + 2)];
  const res = simulateShot(balls, { angle: 0, power: 0.34, spinX: 0, spinY: 0 }, true);
  assert.equal(res.balls[0].pocketed, false, 'Cue ball rolling parallel along rail must not get sucked into side pocket');
  assert.ok(res.balls[0].x > 560, `Expected cue ball to roll past x=500, ended at x=${res.balls[0].x}`);
  assert.equal(res.events.some((e) => e.type === 'pocket' && e.pocketId === 1), false);
});

test('left vs right English deflects cushion rebound in opposite directions', () => {
  // Shoot straight UP into top rail at x=300
  const leftRes = simulateShot([createBall(0, 300, 260)], {
    angle: -Math.PI / 2,
    power: 0.65,
    spinX: -0.8,
    spinY: 0,
  });
  const rightRes = simulateShot([createBall(0, 300, 260)], {
    angle: -Math.PI / 2,
    power: 0.65,
    spinX: 0.8,
    spinY: 0,
  });

  // Right English rebounds right (+x), left English rebounds left (-x)
  assert.ok(rightRes.balls[0].x > 330, `Right English should push cue ball right, got x=${rightRes.balls[0].x}`);
  assert.ok(leftRes.balls[0].x < 270, `Left English should push cue ball left, got x=${leftRes.balls[0].x}`);
});

test('max-power break shot (including 1.4x boost) remains numerically stable and inside table boundaries', () => {
  const rack = createRack(GAME_MODES.EIGHT_BALL);
  const res = simulateShot(rack, { angle: 0, power: 1.0, powerBoost: 1.4, spinX: 0, spinY: 0.2 }, true);

  assert.ok(res.ticks > 50, 'Break shot should run for multiple ticks');
  assert.ok(res.events.some((e) => e.type === 'ball'), 'Break shot must trigger ball collisions');
  assert.ok(res.events.some((e) => e.type === 'rail'), 'Break shot must trigger rail hits');

  for (const b of res.balls) {
    assert.ok(Number.isFinite(b.x) && Number.isFinite(b.y), `Ball ${b.id} has non-finite position`);
    if (!b.pocketed) {
      assert.ok(b.x >= -1 && b.x <= TABLE.WIDTH + 1, `Ball ${b.id} escaped X: ${b.x}`);
      assert.ok(b.y >= -1 && b.y <= TABLE.HEIGHT + 1, `Ball ${b.id} escaped Y: ${b.y}`);
    }
  }
});

test('powerBoost scales shot distance monotonically and clamps extreme values', () => {
  const run = (boost) => simulateShot([createBall(0, 100, 250)], { angle: 0, power: 0.35, powerBoost: boost });
  const r1 = run(1.0);
  const r2 = run(1.2);
  const r3 = run(1.4);
  const rOver = run(99);

  assert.ok(r2.balls[0].x > r1.balls[0].x + 30, '1.2x boost should travel farther than 1.0x');
  assert.ok(r3.balls[0].x > r2.balls[0].x + 30, '1.4x boost should travel farther than 1.2x');
  assert.equal(rOver.params.powerBoost, 1.4, 'Extreme powerBoost must be clamped to MAX_POWER_BOOST');
});

test('cue ball placement validation respects kitchen, overlaps, and cushions', () => {
  const balls = [
    createBall(0, 200, 250),
    createBall(1, 200, 250), // overlapping spot
  ];
  assert.equal(isValidCuePlacement(balls, 200, 250, true), false);
  assert.equal(isValidCuePlacement(balls, 120, 250, true), true);
  assert.equal(isValidCuePlacement(balls, 400, 250, true), false); // outside kitchen
  assert.equal(isValidCuePlacement(balls, 400, 250, false), true); // legal full-table ball-in-hand
  assert.equal(isValidCuePlacement(balls, 4, 250, false), false); // inside rail
});
