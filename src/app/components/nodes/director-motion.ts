import type { Object3D } from 'three';

export type Motion = { clip: string; speed: number; loop: boolean; offset: number };
export type Clip = { name: string; duration: number };
export type StageClock = { seconds: number; playing: boolean };
export const TAKE_LENGTH = 10;
export const FRAME_RATE = 24;
export const CLIP_LABELS: Record<string, string> = {
  idle: '待机', walk: '行走', run: '跑步', agree: '点头', headShake: '摇头', sad_pose: '低落', sneak_pose: '潜行',
};
const clamp = (v: number, min: number, max: number, fallback: number) =>
  Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : fallback;

export function frameTime(seconds: number) {
  return Math.round(clamp(seconds, 0, TAKE_LENGTH, 0) * FRAME_RATE) / FRAME_RATE;
}

export function motionTime(motion: Motion, duration: number, seconds: number) {
  if (!Number.isFinite(duration) || duration <= 0) return 0;
  // The two short pose clips contain a pose, not a repeating gesture.
  if (duration < 0.1) return duration;
  const local = clamp(seconds, 0, TAKE_LENGTH, 0) * clamp(motion.speed, 0.25, 2, 1)
    + clamp(motion.offset, 0, duration, 0);
  return motion.loop ? local % duration : Math.min(duration, local);
}

export function readTransform(obj: Object3D) {
  const position = obj.position.toArray();
  const rotation: [number, number, number] = [obj.rotation.x, obj.rotation.y, obj.rotation.z];
  const scaleXYZ = obj.scale.toArray().map(n => clamp(n, 0.05, 50, 1)) as [number, number, number];
  return { position, rotation, rotationY: rotation[1], scaleXYZ, scale: scaleXYZ[0] };
}

// The render must leave the editable scene unchanged, including objects
// hidden before capture. This includes cancellations and WebGL errors.
export function withoutStageHelpers<T>(scene: Object3D, render: () => T): T {
  const hidden: Object3D[] = [];
  scene.traverse(obj => {
    if (obj.visible && (obj.name.startsWith('stage-helper-') || obj.name.startsWith('stage-camera-') ||
        obj.type === 'TransformControlsRoot' || (obj as Object3D & {isTransformControls?: boolean}).isTransformControls)) {
      hidden.push(obj);
      obj.visible = false;
    }
  });
  try { return render(); } finally { for (const obj of hidden) obj.visible = true; }
}
