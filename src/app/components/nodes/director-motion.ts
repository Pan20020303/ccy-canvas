import type { Object3D } from 'three';

export type Travel = { distance: number; duration: number };
export type Motion = { clip: string; speed: number; loop: boolean; offset: number; travel?: Travel };
type Placement = {
  position: [number, number, number];
  rotationY: number;
  rotation?: [number, number, number];
  motion?: Motion;
};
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

// Approximate forward speeds from the planted portion of Xbot's toe tracks.
// A stride covers less ground on a smaller model, independently of the
// animator's chosen travel duration.
export function strideSpeed(clip: string, depthScale: number) {
  return (clip === 'run' ? 3.6 : 1.6) * clamp(depthScale, 0.01, 100, 1);
}

export function canTravel(clip: string) {
  return clip === 'walk' || clip === 'run';
}

export function travelOf(motion?: Motion) {
  const travel = motion?.travel;
  if (!motion || !canTravel(motion.clip) || !travel ||
      !Number.isFinite(travel.distance) || travel.distance < 0 ||
      !Number.isFinite(travel.duration) || travel.duration <= 0 || travel.duration > TAKE_LENGTH) return;
  return travel;
}

// Store distance along the actor's forward axis so dragging, duplicating
// and turning the actor move the whole route without baking in a seek.
export function travelAt(actor: Placement, seconds: number) {
  const travel = travelOf(actor.motion);
  if (!travel) return { x: 0, z: 0, distance: 0 };
  const yaw = actor.rotation?.[1] ?? actor.rotationY;
  const distance = travel.distance * clamp(seconds / travel.duration, 0, 1, 0);
  return { x: distance * Math.sin(yaw), z: distance * Math.cos(yaw), distance };
}

export function travelTo(actor: Placement, x: number, z: number) {
  const dx = x - actor.position[0], dz = z - actor.position[2];
  const distance = Math.hypot(dx, dz);
  const yaw = distance > 1e-8 ? Math.atan2(dx, dz) : actor.rotation?.[1] ?? actor.rotationY;
  return { distance, yaw };
}

export function travelClipTime(motion: Motion, duration: number, distance: number, depthScale: number) {
  if (!Number.isFinite(duration) || duration <= 0) return 0;
  // Sample by ground distance, not elapsed time. A shorter take increases
  // cadence along with translation. The pose freezes at the endpoint.
  return (distance / strideSpeed(motion.clip, depthScale) + clamp(motion.offset, 0, duration, 0)) % duration;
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
