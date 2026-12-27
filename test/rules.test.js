import test from 'node:test';
import assert from 'node:assert/strict';

import { GAME_MODES } from '../shared/constants.js';
import { createBall, simulateShot } from '../shared/physics.js';
import { createGameState, evaluateShot, getLegalTargetIds } from '../shared/rules.js';

test('8-ball: pocketing a solid on open non-break shot assigns groups and keeps turn', () => {
  const state = createGameState(GAME_MODES.EIGHT_BALL, 0);
  state.breakShot = false;
  state.tableOpen = true;
  state.ballInHand = false;

  const balls = [
    createBall(0, 700, 250),
    createBall(1, 860, 120),
    createBall(8, 300, 350),
    createBall(9, 400, 400),
  ];
  state.balls = balls;

  const events = [
    { type: 'ball', a: 0, b: 1, impact: 300, t: 0.1 },
    { type: 'pocket', ballId: 1, pocketId: 2, t: 0.3 },
  ];
  const postBalls = balls.map((b) => ({ ...b, pocketed: b.id === 1 }));
  const next = evaluateShot(state, postBalls, events);

  assert.equal(next.tableOpen, false);
  assert.deepEqual(next.groups, ['solids', 'stripes']);
  assert.equal(next.currentTurn, 0);
  assert.equal(next.lastSummary.continueTurn, true);
  assert.equal(next.lastSummary.foul, null);
});

test('8-ball: scratch restores cue ball and grants opponent full-table ball-in-hand', () => {
  const state = createGameState(GAME_MODES.EIGHT_BALL, 0);
  state.breakShot = false;
  state.tableOpen = false;
  state.groups = ['solids', 'stripes'];

  const postBalls = state.balls.map((b) => (b.id === 0 ? { ...b, pocketed: true } : { ...b }));
  const events = [
    { type: 'ball', a: 0, b: 2, impact: 200, t: 0.1 },
    { type: 'pocket', ballId: 0, pocketId: 0, t: 0.4 },
  ];

  const next = evaluateShot(state, postBalls, events);
  assert.equal(next.currentTurn, 1);
  assert.equal(next.ballInHand, true);
  assert.equal(next.kitchenOnly, false);
  assert.equal(next.lastSummary.foul, 'scratch');
  assert.equal(next.balls.find((b) => b.id === 0).pocketed, false);
});

test('8-ball: hitting opponent ball first is a foul', () => {
  const state = createGameState(GAME_MODES.EIGHT_BALL, 0);
  state.breakShot = false;
  state.tableOpen = false;
  state.groups = ['solids', 'stripes'];

  const events = [
    { type: 'ball', a: 0, b: 11, impact: 250, t: 0.1 },
    { type: 'rail', ballId: 11, impact: 120, t: 0.2 },
  ];

  const next = evaluateShot(state, state.balls, events);
  assert.equal(next.lastSummary.foul, 'wrong_ball');
  assert.equal(next.currentTurn, 1);
  assert.equal(next.ballInHand, true);
});

test('8-ball: early 8-ball pot loses immediately, legal 8-ball pot wins', () => {
  // Case 1: Early 8-ball while solids still remain
  const s1 = createGameState(GAME_MODES.EIGHT_BALL, 0);
  s1.breakShot = false;
  s1.tableOpen = false;
  s1.groups = ['solids', 'stripes'];
  const post1 = s1.balls.map((b) => (b.id === 8 ? { ...b, pocketed: true } : { ...b }));
  const next1 = evaluateShot(s1, post1, [
    { type: 'ball', a: 0, b: 1, impact: 200, t: 0.1 },
    { type: 'pocket', ballId: 8, pocketId: 2, t: 0.3 },
  ]);
  assert.equal(next1.phase, 'finished');
  assert.equal(next1.winner, 1);
  assert.equal(next1.winReason, 'early_eight');

  // Case 2: All solids cleared -> legally potting 8-ball wins
  const s2 = createGameState(GAME_MODES.EIGHT_BALL, 0);
  s2.breakShot = false;
  s2.tableOpen = false;
  s2.groups = ['solids', 'stripes'];
  for (const b of s2.balls) {
    if (b.id >= 1 && b.id <= 7) b.pocketed = true;
  }
  assert.deepEqual(getLegalTargetIds(s2, 0), [8]);
  const post2 = s2.balls.map((b) => (b.id === 8 ? { ...b, pocketed: true } : { ...b }));
  const next2 = evaluateShot(s2, post2, [
    { type: 'ball', a: 0, b: 8, impact: 320, t: 0.1 },
    { type: 'pocket', ballId: 8, pocketId: 5, t: 0.35 },
  ]);
  assert.equal(next2.phase, 'finished');
  assert.equal(next2.winner, 0);
  assert.equal(next2.winReason, 'eight_ball_win');
});

test('8-ball: 8-ball pocketed on break is re-spotted rather than instant loss', () => {
  const s = createGameState(GAME_MODES.EIGHT_BALL, 0);
  const post = s.balls.map((b) => (b.id === 8 ? { ...b, pocketed: true } : { ...b }));
  const next = evaluateShot(s, post, [
    { type: 'ball', a: 0, b: 1, impact: 600, t: 0.05 },
    { type: 'pocket', ballId: 8, pocketId: 2, t: 0.3 },
    { type: 'rail', ballId: 2, impact: 200, t: 0.4 },
    { type: 'rail', ballId: 3, impact: 200, t: 0.45 },
    { type: 'rail', ballId: 4, impact: 200, t: 0.5 },
  ]);
  assert.equal(next.phase, 'playing');
  assert.equal(next.balls.find((b) => b.id === 8).pocketed, false);
  assert.deepEqual(next.lastSummary.respottedIds, [8]);
});

test('9-ball: must hit lowest ball first; combo 9-ball wins; foul 9-ball respots', () => {
  const s = createGameState(GAME_MODES.NINE_BALL, 0);
  s.breakShot = false;
  for (const b of s.balls) {
    if (b.id === 1 || b.id === 2) b.pocketed = true;
  }
  assert.deepEqual(getLegalTargetIds(s, 0), [3]);

  // Hitting 4 first instead of 3 is a foul & respots 9-ball if pocketed
  const postFoul = s.balls.map((b) => (b.id === 9 ? { ...b, pocketed: true } : { ...b }));
  const nextFoul = evaluateShot(s, postFoul, [
    { type: 'ball', a: 0, b: 4, impact: 260, t: 0.1 },
    { type: 'pocket', ballId: 9, pocketId: 5, t: 0.25 },
  ]);
  assert.equal(nextFoul.phase, 'playing');
  assert.equal(nextFoul.lastSummary.foul, 'wrong_ball');
  assert.equal(nextFoul.balls.find((b) => b.id === 9).pocketed, false);
  assert.equal(nextFoul.currentTurn, 1);
  assert.equal(nextFoul.ballInHand, true);

  // Legal combo: hit 3 first, sink 9 -> immediate win!
  const postWin = s.balls.map((b) => (b.id === 9 ? { ...b, pocketed: true } : { ...b }));
  const nextWin = evaluateShot(s, postWin, [
    { type: 'ball', a: 0, b: 3, impact: 350, t: 0.1 },
    { type: 'ball', a: 3, b: 9, impact: 300, t: 0.18 },
    { type: 'pocket', ballId: 9, pocketId: 5, t: 0.32 },
  ]);
  assert.equal(nextWin.phase, 'finished');
  assert.equal(nextWin.winner, 0);
  assert.equal(nextWin.winReason, 'nine_ball_win');
});
