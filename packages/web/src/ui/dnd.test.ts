// Pointer drag & drop helpers (task 535): insertion slot and edge auto-scroll.
import { describe, expect, it } from 'vitest';
import { edgeSpeed, holdTouch, insertionIndex, isPress, nearestSpan, TOUCH_SLOP } from './dnd.js';

describe('pointer drag helpers (task 535)', () => {
  it('a touch long press released on the spot is a press (VM-1629), a moved finger or a mouse is a drag', () => {
    expect(isPress(true, 100, 100, 103, 104)).toBe(true);
    expect(isPress(true, 100, 100, 100 + TOUCH_SLOP + 1, 100)).toBe(false);
    expect(isPress(false, 100, 100, 100, 100)).toBe(false);
  });

  it('holds the touch on the touched element, also when it has left the document (VM-2598)', () => {
    const row = new EventTarget(); // no parent: nothing bubbles to window
    let active = false;
    const free = holdTouch(row, () => active);
    const prevented = () => {
      const move = new Event('touchmove', { cancelable: true });
      row.dispatchEvent(move);
      return move.defaultPrevented;
    };
    expect(prevented()).toBe(false); // before the long press the finger scrolls
    active = true;
    expect(prevented()).toBe(true);
    free();
    expect(prevented()).toBe(false);
  });

  it('insertion index: before the first item whose midpoint is below the pointer', () => {
    expect(insertionIndex([], 50)).toBe(0);
    expect(insertionIndex([20, 60, 100], 10)).toBe(0);
    expect(insertionIndex([20, 60, 100], 40)).toBe(1);
    expect(insertionIndex([20, 60, 100], 99)).toBe(2);
    expect(insertionIndex([20, 60, 100], 140)).toBe(3);
  });

  it('nearest span: the zone that gets a drop beside the zones of a column (VM-2723)', () => {
    const zones = [
      { top: 40, bottom: 90 },
      { top: 120, bottom: 200 },
    ];
    expect(nearestSpan([], 50)).toBe(-1);
    expect(nearestSpan(zones, 10)).toBe(0); // the column's header
    expect(nearestSpan(zones, 100)).toBe(0);
    expect(nearestSpan(zones, 112)).toBe(1);
    expect(nearestSpan(zones, 455)).toBe(1); // the free space below the last card
  });

  it('edge speed: scrolls toward the near edge, faster closer to it, still in the middle', () => {
    expect(edgeSpeed(300, 0, 600)).toBe(0);
    expect(edgeSpeed(40, 0, 600)).toBeLessThan(0);
    expect(edgeSpeed(560, 0, 600)).toBeGreaterThan(0);
    expect(Math.abs(edgeSpeed(2, 0, 600))).toBeGreaterThan(Math.abs(edgeSpeed(40, 0, 600)));
    expect(edgeSpeed(-20, 0, 600)).toBe(-16);
    expect(edgeSpeed(620, 0, 600)).toBe(16);
    // A tiny container still has a still middle.
    expect(edgeSpeed(30, 0, 60)).toBe(0);
    expect(edgeSpeed(5, 5, 5)).toBe(0);
  });
});
