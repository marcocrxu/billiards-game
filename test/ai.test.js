import test from 'node:test';
import assert from 'node:assert/strict';

import { GAME_MODES } from '../shared/constants.js';
import { createBall, isValidCuePlacement, simulateShot } from '../shared/physics.js';
import { createGameState, evaluateShot } from '../shared/rules.js';
import { chooseAiBallPlacement, chooseAiShot } from '../shared/ai.js';

test('AI chooses legal break shot and valid ball-in-hand spot', () => {
  const state = createGameState(GAME_MODES.EIGHT_BALL, 1);
  const decision = chooseAiShot(state, 'hard', () => 0.5);

  assert.ok(Number.isFinite(decision.angle));
  assert.ok(decision.power >= 0.9 && decision.power <= 1.0);
  assert.ok(decision.cuePlacement);
  assert.equal(
    isValidCuePlacement(state.balls, decision.cuePlacement.x, decision.cuePlacement.y, true),
    true
  );
});

test('Hard AI reliably sinks an open direct shot without fouling', () => {
  const state = createGameState(GAME_MODES.EIGHT_BALL, 1);
  state.breakShot = false;
  state.tableOpen = false;
  state.ballInHand = false;
  state.groups = ['solids', 'stripes'];
  state.balls = [
    createBall(0, 620, 260),
    createBall(10, 840, 120), // Clean shot into TR corner pocket (1006, -6)
    createBall(2, 220, 410),
    createBall(8, 320, 380),
  ];

  // Zero-noise RNG (0.5 -> 0 jitter) tests exact shot targeting
  const decision = chooseAiShot(state, 'hard', () => 0.5);
  const sim = simulateShot(state.balls, decision, true);
  const next = evaluateShot(state, sim.balls, sim.events);

  assert.equal(next.lastSummary.foul, null);
  assert.ok(next.lastSummary.pocketedIds.includes(10), 'Hard AI should sink open ball 10');
});

test('AI Ball-in-Hand placement finds valid unobstructed line behind target', () => {
  const state = createGameState(GAME_MODES.NINE_BALL, 1);
  state.breakShot = false;
  state.ballInHand = true;
  state.kitchenOnly = false;
  state.balls = [
    createBall(0, 200, 250),
    createBall(5, 760, 180),
    createBall(9, 420, 340),
  ];

  const spot = chooseAiBallPlacement(state, 'medium');
  assert.equal(isValidCuePlacement(state.balls, spot.x, spot.y, false), true);
});
