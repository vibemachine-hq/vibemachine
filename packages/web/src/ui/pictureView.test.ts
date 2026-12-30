import { describe, expect, it } from 'vitest';
import {
  clampView,
  dataUrlSize,
  doubleScale,
  fitScale,
  MAX_SCALE,
  onPicture,
  slideAt,
  slideTarget,
  stepScale,
  swipeStep,
  wheelFactor,
  zoomAt,
} from './pictureView.js';

const stage = { w: 400, h: 300 };
const pic = { w: 800, h: 600 };

describe('picture viewer geometry (VM-3121)', () => {
  it('fits a large picture and never enlarges a small one', () => {
    expect(fitScale(pic, stage)).toBe(0.5);
    expect(fitScale({ w: 100, h: 50 }, stage)).toBe(1);
    expect(fitScale({ w: 0, h: 0 }, stage)).toBe(1);
  });

  it('zooms with the spot under the pointer staying there', () => {
    const at = { x: 100, y: -50 };
    const v = zoomAt({ scale: 0.5, x: 0, y: 0 }, 2, at, pic, stage);
    expect(v.scale).toBe(2);
    // The picture pixel under the pointer: (at - pan) / scale, before and after.
    expect((at.x - v.x) / v.scale).toBeCloseTo(100 / 0.5);
    expect((at.y - v.y) / v.scale).toBeCloseTo(-50 / 0.5);
  });

  it('keeps zoom and pan within limits', () => {
    expect(clampView({ scale: 1, x: 999, y: -999 }, pic, stage)).toEqual({ scale: 1, x: 200, y: -150 });
    expect(clampView({ scale: 0.01, x: 50, y: 50 }, pic, stage)).toEqual({ scale: 0.5, x: 0, y: 0 });
    expect(zoomAt({ scale: 4, x: 0, y: 0 }, 99, { x: 0, y: 0 }, pic, stage).scale).toBe(MAX_SCALE);
  });

  it('+ and - walk the steps between the fitted size and the largest', () => {
    expect(stepScale(0.5, 1, 0.5)).toBe(0.75);
    expect(stepScale(0.33, 1, 0.33)).toBe(0.5);
    expect(stepScale(0.5, -1, 0.33)).toBe(0.33);
    expect(stepScale(MAX_SCALE, 1, 0.5)).toBe(MAX_SCALE);
  });

  it('a double click goes to the real size, or enlarges what already fits', () => {
    expect(doubleScale(0.5)).toBe(1);
    expect(doubleScale(0.05)).toBeCloseTo(0.2);
    expect(doubleScale(1)).toBe(2);
  });

  it('tells a click on the picture from one beside it', () => {
    const v = { scale: 0.25, x: 0, y: 0 };
    expect(onPicture({ x: 99, y: 74 }, v, pic)).toBe(true);
    expect(onPicture({ x: 101, y: 0 }, v, pic)).toBe(false);
  });

  it('wheel up zooms in, down out, one event never jumps', () => {
    expect(wheelFactor({ deltaY: -100, deltaMode: 0, ctrlKey: false })).toBeGreaterThan(1);
    expect(wheelFactor({ deltaY: 100, deltaMode: 0, ctrlKey: false })).toBeLessThan(1);
    expect(wheelFactor({ deltaY: -9999, deltaMode: 0, ctrlKey: false })).toBeLessThan(1.6);
  });

  it('a swipe is far or quick, and horizontal', () => {
    expect(swipeStep(-90, 10, 600)).toBe(1);
    expect(swipeStep(40, 5, 60)).toBe(-1);
    expect(swipeStep(-40, 5, 600)).toBe(0);
    expect(swipeStep(-90, 200, 200)).toBe(0);
  });

  it('counts the bytes of a data URL', () => {
    expect(dataUrlSize('data:image/png;base64,QUJD')).toBe(3);
    expect(dataUrlSize('data:image/png;base64,QUI=')).toBe(2);
    expect(dataUrlSize('/api/v1/artifacts/x/content')).toBeNull();
  });
});

describe('picture carousel positions (VM-3121)', () => {
  // Four 420 px slides in a 900 px strip: two are seen at once, so the last two starts lie beyond the end.
  const strip = { starts: [0, 428, 856, 1284], max: 804 };

  it('is at the nearest slide, and at the last one at the end', () => {
    expect(slideAt(0, strip)).toBe(0);
    expect(slideAt(430, strip)).toBe(1);
    expect(slideAt(804, strip)).toBe(3);
    expect(slideAt(0, { starts: [0, 100], max: 0 })).toBe(0);
  });

  it('every step moves the strip, back from the end too', () => {
    expect(slideTarget(0, 1, strip)).toBe(428);
    expect(slideTarget(428, 1, strip)).toBe(804);
    expect(slideTarget(804, 1, strip)).toBeNull();
    expect(slideTarget(804, -1, strip)).toBe(428);
    expect(slideTarget(0, -1, strip)).toBeNull();
  });
});
