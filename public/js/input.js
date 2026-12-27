/**
 * Unified desktop & mobile pointer/keyboard aiming controller for billiards.
 *
 * Design:
 * - Table canvas interaction ONLY controls aiming (and Ball-in-Hand cue ball placement).
 * - Shooting is strictly performed via the dedicated left-side pull-down cue rail,
 *   so moving or releasing on the table can NEVER accidentally fire a shot and moving
 *   the cursor over to the left shoot bar or right fine-aim wheel NEVER disturbs your aim!
 */

import { TABLE } from '../shared/constants.js';
import { isValidCuePlacement } from '../shared/physics.js';

const R = TABLE.BALL_RADIUS;

function normalizeAngle(a) {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

export class InputController {
  constructor(canvas, renderer, callbacks) {
    this.canvas = canvas;
    this.renderer = renderer;
    this.cb = callbacks;

    this.angle = 0;
    this.power = 0;
    this.spinX = 0;
    this.spinY = 0;
    this.locked = false;

    this.isAimDragging = false;
    this.isTouchPlacing = false;
    this._activePointerId = null;
    this._dragLastAngle = null;
    this._dragLastClientX = 0;
    this._dragLastClientY = 0;
    this._dragMovedPx = 0;
    this._shiftHeld = false;

    this.cuePreviewPos = { x: TABLE.HEAD_STRING_X, y: TABLE.CENTER_Y };

    this._bindEvents();
  }

  _getActiveRenderer() {
    const ctx = this.cb.getContext();
    return ctx?.activeRenderer || this.renderer;
  }

  _is3D() {
    const ctx = this.cb.getContext();
    return !!ctx?.is3D;
  }

  setAngle(angle) {
    this.angle = normalizeAngle(angle);
    this.cb.onAimChange?.(this.getAimState());
  }

  setSpin(spinX, spinY) {
    const mag = Math.hypot(spinX, spinY);
    const maxR = 0.85;
    if (mag > maxR) {
      spinX = (spinX / mag) * maxR;
      spinY = (spinY / mag) * maxR;
    }
    this.spinX = Math.round(spinX * 1000) / 1000;
    this.spinY = Math.round(spinY * 1000) / 1000;
    this.cb.onAimChange?.(this.getAimState());
  }

  resetSpin() {
    this.setSpin(0, 0);
  }

  toggleLock() {
    this.locked = !this.locked;
    this.cb.onLockChange?.(this.locked);
    this.cb.onAimChange?.(this.getAimState());
    return this.locked;
  }

  setLocked(val) {
    this.locked = !!val;
    this.cb.onLockChange?.(this.locked);
  }

  getAimState() {
    return {
      angle: this.angle,
      power: this.power,
      spinX: this.spinX,
      spinY: this.spinY,
      locked: this.locked,
      aiming: this.isAimDragging || this.power > 0,
    };
  }

  _getCueBall() {
    const ctx = this.cb.getContext();
    return ctx?.balls?.find((b) => b.id === 0) || null;
  }

  _clampCuePreview(pt, kitchenOnly) {
    const minX = R + 3;
    const maxX = kitchenOnly ? TABLE.HEAD_STRING_X : TABLE.WIDTH - R - 3;
    const minY = R + 3;
    const maxY = TABLE.HEIGHT - R - 3;
    return {
      x: Math.max(minX, Math.min(maxX, pt.x)),
      y: Math.max(minY, Math.min(maxY, pt.y)),
    };
  }

  _bindEvents() {
    const c = this.canvas;

    c.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const ctx = this.cb.getContext();
      if (!ctx.canControl || ctx.simulating || ctx.isPlacingBall) return;
      this.toggleLock();
    });

    c.addEventListener('pointerdown', (e) => {
      if (e.button === 2) return; // right-click handled by contextmenu
      this.cb.onUserInteract?.();

      const ctx = this.cb.getContext();
      if (!ctx.canControl || ctx.simulating) return;

      const isTouch = e.pointerType === 'touch';
      const activeRenderer = this._getActiveRenderer();
      const is3D = this._is3D();
      const touchClientY = isTouch ? e.clientY - 34 : e.clientY;
      const pt = activeRenderer.screenToPlayfield(
        e.clientX,
        isTouch && ctx.isPlacingBall ? touchClientY : e.clientY
      );

      // 1. Ball-in-Hand placement
      if (ctx.isPlacingBall && ctx.gameState?.ballInHand) {
        const clamped = this._clampCuePreview(pt, ctx.gameState.kitchenOnly);
        this.cuePreviewPos = clamped;
        this.cb.onCuePreviewMove?.(clamped.x, clamped.y);
        if (isTouch) {
          this.isTouchPlacing = true;
          this._activePointerId = e.pointerId;
          try { c.setPointerCapture(e.pointerId); } catch {}
          return;
        }
        if (isValidCuePlacement(ctx.balls, clamped.x, clamped.y, ctx.gameState.kitchenOnly)) {
          this.cb.onPlaceCue?.(clamped.x, clamped.y);
        } else {
          this.cb.onInvalidPlacement?.();
        }
        return;
      }

      // 2. If ball-in-hand is still active (already placed once), clicking/tapping cue ball picks it back up
      const cue = this._getCueBall();
      if (cue && !cue.pocketed && ctx.gameState?.ballInHand) {
        if (Math.hypot(pt.x - cue.x, pt.y - cue.y) <= R * (isTouch ? 2.1 : 1.5)) {
          this.cuePreviewPos = { x: cue.x, y: cue.y };
          this.cb.onPickupCue?.();
          if (isTouch) {
            this.isTouchPlacing = true;
            this._activePointerId = e.pointerId;
            try { c.setPointerCapture(e.pointerId); } catch {}
          }
          return;
        }
      }

      if (!cue || cue.pocketed) return;

      // 3. Canvas press/drag ONLY adjusts aim direction (never charges or fires!)
      if (this.locked) return;

      this.isAimDragging = true;
      this._activePointerId = e.pointerId;
      this._dragLastClientX = e.clientX;
      this._dragLastClientY = e.clientY;
      this._dragMovedPx = 0;

      if (!is3D) {
        const dx = pt.x - cue.x;
        const dy = pt.y - cue.y;
        if (Math.hypot(dx, dy) > 10) {
          const pointerAngle = Math.atan2(dy, dx);
          this._dragLastAngle = pointerAngle;
          this.angle = pointerAngle;
          this.cb.onAimChange?.(this.getAimState());
        } else {
          this._dragLastAngle = null;
        }
      }
      try { c.setPointerCapture(e.pointerId); } catch {}
    });

    c.addEventListener('pointermove', (e) => {
      const ctx = this.cb.getContext();
      if (!ctx.canControl || ctx.simulating) return;

      const isTouch = e.pointerType === 'touch';
      const activeRenderer = this._getActiveRenderer();
      const is3D = this._is3D();

      // Ball-in-Hand live placement preview (desktop hover or touch drag)
      if (ctx.isPlacingBall && ctx.gameState?.ballInHand) {
        if (isTouch && !this.isTouchPlacing) return;
        const pt = activeRenderer.screenToPlayfield(
          e.clientX,
          isTouch ? e.clientY - 34 : e.clientY
        );
        const clamped = this._clampCuePreview(pt, ctx.gameState.kitchenOnly);
        this.cuePreviewPos = clamped;
        this.cb.onCuePreviewMove?.(clamped.x, clamped.y);
        return;
      }

      // Only rotate aim while actively dragging on the table canvas!
      if (!this.isAimDragging || this.locked) return;
      if (this._activePointerId !== null && e.pointerId !== this._activePointerId) return;

      const cue = this._getCueBall();
      if (!cue || cue.pocketed) return;

      const dClientX = e.clientX - this._dragLastClientX;
      const dClientY = e.clientY - this._dragLastClientY;
      this._dragLastClientX = e.clientX;
      this._dragLastClientY = e.clientY;
      this._dragMovedPx += Math.hypot(dClientX, dClientY);

      if (is3D) {
        // 3D first-person shooter controls:
        // Horizontal drag orbits smoothly around the cue ball (drag right -> aim right!)
        // Vertical drag raises/lowers your head (drag up -> stand taller, drag down -> crouch low over cue!)
        const fine = (this._shiftHeld || e.shiftKey) ? 0.2 : 1.0;
        const yawSens = 0.0044 * fine;
        const pitchSens = 0.0028;
        if (Math.abs(dClientX) > 0) {
          this.angle = normalizeAngle(this.angle + dClientX * yawSens);
          this.cb.onAimChange?.(this.getAimState());
        }
        if (Math.abs(dClientY) > 0 && Math.abs(dClientY) > Math.abs(dClientX) * 0.35) {
          this.cb.on3DPitchDelta?.(-dClientY * pitchSens);
        }
        return;
      }

      const pt = activeRenderer.screenToPlayfield(e.clientX, e.clientY);
      const dx = pt.x - cue.x;
      const dy = pt.y - cue.y;
      if (Math.hypot(dx, dy) > 10) {
        const pointerAngle = Math.atan2(dy, dx);
        if (this._dragLastAngle !== null) {
          const delta = normalizeAngle(pointerAngle - this._dragLastAngle);
          const gain = (this._shiftHeld || e.shiftKey) ? 0.16 : 1.0;
          this.angle = normalizeAngle(this.angle + delta * gain);
        } else {
          this.angle = pointerAngle;
        }
        this._dragLastAngle = pointerAngle;
        this.cb.onAimChange?.(this.getAimState());
      }
    });

    const endPointer = (e) => {
      if (this._activePointerId !== null && e.pointerId !== this._activePointerId) return;

      if (this.isTouchPlacing) {
        this.isTouchPlacing = false;
        this._activePointerId = null;
        try { if (c.hasPointerCapture(e.pointerId)) c.releasePointerCapture(e.pointerId); } catch {}
        const ctx = this.cb.getContext();
        if (ctx.canControl && !ctx.simulating && ctx.isPlacingBall && ctx.gameState?.ballInHand) {
          const { x, y } = this.cuePreviewPos;
          if (isValidCuePlacement(ctx.balls, x, y, ctx.gameState.kitchenOnly)) {
            this.cb.onPlaceCue?.(x, y);
          } else {
            this.cb.onInvalidPlacement?.();
          }
        }
        return;
      }

      if (this.isAimDragging) {
        const wasShortTap = this._dragMovedPx < 7;
        this.isAimDragging = false;
        this._dragLastAngle = null;
        this._activePointerId = null;
        try { if (c.hasPointerCapture(e.pointerId)) c.releasePointerCapture(e.pointerId); } catch {}

        // In 3D mode, tapping directly on any object ball auto-aims right at it!
        if (wasShortTap && this._is3D() && !this.locked) {
          const ctx = this.cb.getContext();
          const activeRenderer = this._getActiveRenderer();
          const cue = this._getCueBall();
          if (cue && !cue.pocketed && activeRenderer?.pickBallAtScreen) {
            const picked = activeRenderer.pickBallAtScreen(ctx.balls, e.clientX, e.clientY);
            if (picked) {
              this.angle = Math.atan2(picked.y - cue.y, picked.x - cue.x);
              this.cb.onAimChange?.(this.getAimState());
              return;
            }
          }
        }
        this.cb.onAimChange?.(this.getAimState());
      }
    };

    c.addEventListener('pointerup', endPointer);
    c.addEventListener('pointercancel', () => {
      this.isAimDragging = false;
      this.isTouchPlacing = false;
      this._dragLastAngle = null;
      this._activePointerId = null;
    });

    // Mouse wheel fine-aim adjustment over canvas
    c.addEventListener('wheel', (e) => {
      const ctx = this.cb.getContext();
      if (!ctx.canControl || ctx.simulating || ctx.isPlacingBall || this.locked) return;
      e.preventDefault();
      const step = (e.shiftKey ? 0.0012 : 0.0045) * Math.sign(e.deltaY);
      this.angle = normalizeAngle(this.angle + step);
      this.cb.onAimChange?.(this.getAimState());
    }, { passive: false });

    // Keyboard fine-aim shortcuts
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Shift') this._shiftHeld = true;
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      const ctx = this.cb.getContext();
      if (!ctx.canControl || ctx.simulating) return;

      if (e.code === 'Space' && !ctx.isPlacingBall) {
        e.preventDefault();
        this.toggleLock();
      } else if ((e.key === 'v' || e.key === 'V') && this._is3D()) {
        e.preventDefault();
        this.cb.onToggle3DOverview?.();
      } else if (e.key === 'ArrowLeft' && !ctx.isPlacingBall && !this.locked) {
        e.preventDefault();
        this.angle = normalizeAngle(this.angle - (e.shiftKey ? 0.0015 : 0.008));
        this.cb.onAimChange?.(this.getAimState());
      } else if (e.key === 'ArrowRight' && !ctx.isPlacingBall && !this.locked) {
        e.preventDefault();
        this.angle = normalizeAngle(this.angle + (e.shiftKey ? 0.0015 : 0.008));
        this.cb.onAimChange?.(this.getAimState());
      }
    });

    window.addEventListener('keyup', (e) => {
      if (e.key === 'Shift') this._shiftHeld = false;
    });
  }
}
