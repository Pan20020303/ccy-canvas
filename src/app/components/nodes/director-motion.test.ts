import { Group, Scene, Vector3 } from 'three';
import { expect, it } from 'vitest';
import { DEFAULT_ACTOR } from './director-actors';
import { DirectorHistory } from './director-history';
import { frameTime, readTransform, travelAt, travelClipTime, travelOf, travelTo, withoutStageHelpers } from './director-motion';

const walk = { clip: 'walk', loop: true, speed: 1, offset: 0 };
const path = { ...walk, travel: { distance: 5, duration: 2 } };

it('leaves in-place, non-locomotion and invalid motion data at the original anchor', () => {
  for (const motion of [undefined, walk, { ...path, clip: 'idle' },
    { ...walk, travel: { distance: NaN, duration: 2 } },
    { ...walk, travel: { distance: 1, duration: 0 } },
    { ...walk, travel: { distance: 1, duration: 11 } }]) {
    expect(travelOf(motion)).toBeUndefined();
    expect(travelAt({ ...DEFAULT_ACTOR, motion }, 1)).toEqual({ x: 0, z: 0, distance: 0 });
  }
});

it('round trips negative world coordinates and seeks without moving the saved anchor', () => {
  const start = { ...DEFAULT_ACTOR, position: [2, 1, 3] as [number, number, number] };
  const { yaw, distance } = travelTo(start, -1, -1);
  expect(distance).toBe(5);
  const actor = { ...start, rotationY: yaw, motion: path };
  const offset = travelAt(actor, 1);
  expect(offset.x).toBeCloseTo(-1.5);
  expect(offset.z).toBeCloseTo(-2);
  expect(travelAt(actor, 10)).toEqual(travelAt(actor, 2));
  expect(travelAt(actor, -1).distance).toBe(0);
  expect(travelAt(JSON.parse(JSON.stringify(actor)), frameTime(1))).toEqual(offset);
  expect(travelAt({ ...actor, rotationY: 0 }, 1)).toEqual({ x: 0, z: 2.5, distance: 2.5 });
  expect(travelTo(actor, 2, 3)).toEqual({ distance: 0, yaw });

  const parent = new Group(), anchor = new Group();
  parent.position.set(offset.x, 0, offset.z);
  anchor.position.fromArray(actor.position);
  parent.add(anchor);
  expect(anchor.getWorldPosition(new Vector3()).toArray()).toEqual([expect.closeTo(0.5), 1, expect.closeTo(1)]);
  expect(readTransform(anchor).position).toEqual(start.position);
});

it('synchronizes cadence with distance, including smaller actors and the held endpoint', () => {
  const actor = { ...DEFAULT_ACTOR, motion: path };
  const slower = { ...actor, motion: { ...walk, travel: { distance: 5, duration: 6 } } };
  const time = (a: typeof actor, s: number) => travelClipTime(a.motion, 0.97, travelAt(a, s).distance, 1);
  expect(time(actor, 1)).toEqual(time(slower, 3));
  expect(time(actor, 9)).toEqual(time(actor, 2));
  expect(travelClipTime(walk, 0.97, 0.8, 0.5)).toBeCloseTo(0.03);
  expect(travelClipTime({ ...walk, clip: 'run', offset: 0.1 }, 0.7, 1.8, 1)).toBeCloseTo(0.6);
});

it('keeps a route toggle separate from a duration gesture and hides guides on capture', () => {
  const scene = (duration?: number) => ({ actors: [{ ...DEFAULT_ACTOR, motion:
    duration ? { ...walk, travel: { distance: 5, duration } } : walk }] });
  const initial = scene();
  const history = new DirectorHistory(initial);
  const enabled = scene(1);
  history.record(enabled, 0);
  history.record(scene(2), 12);
  history.record(scene(3), 23);
  expect(history.undo()).toBe(enabled);
  expect(history.undo()).toBe(initial);

  const stage = new Scene(), guide = new Group();
  guide.name = 'stage-helper-travel';
  stage.add(guide);
  withoutStageHelpers(stage, () => expect(guide.visible).toBe(false));
  expect(guide.visible).toBe(true);
});
