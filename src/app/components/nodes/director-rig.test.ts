import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { POSE_PRESETS } from './director-actors';
import { travelClipTime } from './director-motion';
import { createDirectorRig, directorClips, type DirectorRig } from './director-rig';

let model: GLTF;
const rigs: DirectorRig[] = [];

beforeAll(async () => {
  const bytes = readFileSync('public/mannequins/xbot.glb');
  model = await new GLTFLoader().parseAsync(new Uint8Array(bytes).buffer, '');
  model.scene.updateMatrixWorld(true);
});

function actor() {
  const rig = createDirectorRig(model.scene, model.animations);
  rigs.push(rig);
  return rig;
}

afterEach(() => {
  for (const rig of rigs.splice(0)) rig.dispose();
  vi.restoreAllMocks();
});

function bone(root: THREE.Object3D, name: string) {
  return root.getObjectByName('mixamorig' + name) as THREE.Bone;
}

function position(root: THREE.Object3D, name: string) {
  return bone(root, name).getWorldPosition(new THREE.Vector3());
}

function surface(root: THREE.Object3D) {
  return root.getObjectByName('Beta_Surface') as THREE.SkinnedMesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
}

function snapshot(root: THREE.Object3D) {
  return surface(root).skeleton.bones.map(b => b.matrixWorld.toArray());
}

describe('director rig with bundled Xbot', () => {
  it('samples all seven native clips at their exact final key and supports backwards seeks', () => {
    const { root, apply } = actor();
    const clips = directorClips(model.animations);
    expect(clips.map(c => c.name)).toEqual(['agree', 'headShake', 'idle', 'run', 'sad_pose', 'sneak_pose', 'walk']);
    const rest = snapshot(model.scene);
    for (const { name, duration } of clips) {
      const track = model.animations.find(c => c.name === name)!.tracks.find(t => t.name === 'mixamorigHead.quaternion')!;
      apply({}, name, duration + 5, 1);
      expect(snapshot(root)).not.toEqual(rest);
      expect(bone(root, 'Head').quaternion.toArray()).toEqual(Array.from(track.values.slice(-4), n => expect.closeTo(n, 6)));
      apply({}, name, -1, 1);
      expect(bone(root, 'Head').quaternion.toArray()).toEqual(Array.from(track.values.slice(0, 4), n => expect.closeTo(n, 6)));
    }
    apply({}, 'removed-clip', 1, 1);
    expect(snapshot(root)).toEqual(rest);
  });

  it('restores the exact same frame after a different pose, time and animation', () => {
    const { root, apply } = actor();
    const pose = { head: [0.1, -0.2, 0.3] as [number, number, number] };
    apply({}, 'walk', 0.14, 1);
    const unedited = snapshot(root);
    apply(pose, 'walk', 0.14, 1.18);
    const composed = snapshot(root);
    expect(composed).not.toEqual(unedited);
    for (let i = 0; i < 8; i++) apply(pose, 'walk', 0.14, 1.18);
    expect(snapshot(root)).toEqual(composed);
    apply({}, 'walk', 0.6, 1);
    expect(snapshot(root)).not.toEqual(unedited);
    apply({}, 'sneak_pose', 1, 1);
    apply(pose, 'walk', 0.14, 1.18);
    expect(snapshot(root)).toEqual(composed);
    apply({}, 'walk', 0.14, 1);
    expect(snapshot(root)).toEqual(unedited);
  });

  it('anchors planar motion to the actor and preserves animated hip height', () => {
    const { root, apply } = actor();
    root.position.set(7, 0, -3);
    root.rotation.y = 0.9;
    const initial = position(root, 'Hips');
    const y = new Set<number>();
    for (const seconds of [0, 0.1, 0.3, 0.6]) {
      apply({}, 'run', seconds, 1);
      const hips = position(root, 'Hips');
      expect(hips.x).toBeCloseTo(initial.x, 6);
      expect(hips.z).toBeCloseTo(initial.z, 6);
      y.add(hips.y);
    }
    expect(Math.max(...y) - Math.min(...y)).toBeGreaterThan(0.02);
    expect(root.position.toArray()).toEqual([7, 0, -3]);
    expect(root.rotation.y).toBe(0.9);
  });

  it.each([
    ['walk', 0.64, 0.96],
    ['run', 1.08, 1.44],
  ] as const)('keeps the planted toe nearly fixed in world space during %s travel', (clip, from, to) => {
    const {root, apply} = actor();
    const duration = model.animations.find(c => c.name === clip)!.duration;
    const foot = (distance: number) => {
      const motion = {clip, loop: true, speed: 1, offset: 0};
      root.position.z = distance;
      apply({}, clip, travelClipTime(motion, duration, distance, 1), 1);
      return position(root, 'LeftToe_End');
    };
    expect(foot(from).distanceTo(foot(to))).toBeLessThan(0.04);
  });

  it('lowers both arms, flexes both elbows forward and scales the head independently', () => {
    const { root, apply } = actor();
    const down = Math.PI / 2;
    apply({
      shoulderL: [0, 0, -down], shoulderR: [0, 0, down],
      elbowL: [down, 0, 0], elbowR: [down, 0, 0],
    }, undefined, 0, 1.18);
    for (const side of ['Left', 'Right']) {
      const shoulder = position(root, side + 'Arm');
      const elbow = position(root, side + 'ForeArm');
      const wrist = position(root, side + 'Hand');
      expect(shoulder.y - elbow.y).toBeGreaterThan(0.25);
      expect(wrist.z - elbow.z).toBeGreaterThan(0.25);
    }
    const height = (scene: THREE.Object3D) => position(scene, 'HeadTop_End').distanceTo(position(scene, 'Head'));
    expect(height(root) / height(model.scene)).toBeCloseTo(1.18);
    expect(position(root, 'Head')).toEqual(position(model.scene, 'Head'));
    apply({}, 'idle', 0.5, 1);
    apply({}, undefined, 0, 1);
    expect(snapshot(root)).toEqual(snapshot(model.scene));
  });

  it('grounds both seated feet and preserves the actor transform and normal standing height', () => {
    const { root, apply } = actor();
    root.position.set(2, 0.15, 4);
    root.scale.set(0.78, 0.72, 0.78);
    root.rotation.y = 1;
    const toe = () => position(root, 'LeftToe_End').y;
    const floor = toe();
    const hip = position(root, 'Hips').y;
    for (let i = 0; i < 3; i++) {
      apply({
        hipL: [-Math.PI / 2, 0, 0], hipR: [-Math.PI / 2, 0, 0],
        kneeL: [Math.PI / 2, 0, 0], kneeR: [Math.PI / 2, 0, 0],
      }, undefined, 0, 1.18);
      expect(toe()).toBeCloseTo(floor, 4);
      expect(position(root, 'RightToe_End').y).toBeCloseTo(floor, 4);
      expect(position(root, 'Hips').y).toBeLessThan(hip - 0.3);
    }
    apply({}, undefined, 0, 1);
    expect(position(root, 'Hips').y).toBeCloseTo(hip, 6);
    expect(root.position.toArray()).toEqual([2, 0.15, 4]);
  });

  it('allows lifting the upper arm over a native idle frame without twisting it in place', () => {
    const { root, apply } = actor();
    apply({}, 'idle', 0.2, 1);
    const start = position(root, 'LeftForeArm');
    apply({ shoulderL: [-0.3, 0, 0] }, 'idle', 0.2, 1);
    expect(position(root, 'LeftForeArm').z).toBeGreaterThan(start.z + 0.05);
  });

  it('keeps both hands at hip level or in front of the face for two-handed presets', () => {
    const { root, apply } = actor();
    apply(POSE_PRESETS['叉腰'], undefined, 0, 1);
    for (const side of ['Left', 'Right']) {
      const wrist = position(root, side + 'Hand');
      expect(Math.abs(wrist.y - position(root, 'Hips').y)).toBeLessThan(0.05);
      expect(Math.abs(wrist.x)).toBeCloseTo(0.17, 2);
      expect(Math.abs(position(root, side + 'ForeArm').x)).toBeGreaterThan(Math.abs(wrist.x));
    }
    apply(POSE_PRESETS['拍照'], undefined, 0, 1);
    const head = position(root, 'Head');
    for (const side of ['Left', 'Right']) {
      const wrist = position(root, side + 'Hand');
      const finger = position(root, side + 'HandMiddle4');
      expect(wrist.z - head.z).toBeGreaterThan(0.2);
      expect(Math.abs(wrist.y - head.y)).toBeLessThan(0.05);
      expect(finger.y).toBeGreaterThan(head.y + 0.1);
      expect(Math.sign(finger.x)).toBe(Math.sign(wrist.x));
    }
  });

  it('positions the right hand at the chin, overhead or straight ahead for one-handed presets', () => {
    const { root, apply } = actor();
    apply(POSE_PRESETS['思考'], undefined, 0, 1);
    const finger = position(root, 'RightHandMiddle4').sub(position(root, 'Head'));
    expect(finger.z).toBeGreaterThan(0.09);
    expect(finger.length()).toBeLessThan(0.15);
    for (const name of ['招手', '举手']) {
      apply(POSE_PRESETS[name], undefined, 0, 1);
      expect(position(root, 'RightHand').y).toBeGreaterThan(position(root, 'HeadTop_End').y);
      expect(position(root, 'RightHand').x).toBeLessThan(-0.2);
      expect(position(root, 'LeftHand').y).toBeLessThan(position(root, 'Hips').y);
    }
    apply(POSE_PRESETS['指向'], undefined, 0, 1);
    const reach = position(root, 'RightHand').sub(position(root, 'RightArm'));
    expect(reach.z).toBeGreaterThan(0.54);
    expect(Math.abs(reach.y)).toBeLessThan(0.02);
  });

  it('rejects an empty scene so the stage can use the procedural fallback', () => {
    expect(() => createDirectorRig(new THREE.Group(), [])).toThrow(/skeleton/);
  });

  it('allows picking a raised hand after the first raycast was made in a seated pose', () => {
    const { root, apply } = actor();
    const cast = (target: THREE.Vector3) => {
      const ray = new THREE.Raycaster(target.clone().add(new THREE.Vector3(0, 0, 2)), new THREE.Vector3(0, 0, -1));
      return ray.intersectObject(root).length;
    };
    apply({
      hipL: [-Math.PI / 2, 0, 0], hipR: [-Math.PI / 2, 0, 0],
      kneeL: [Math.PI / 2, 0, 0], kneeR: [Math.PI / 2, 0, 0],
      shoulderL: [0, 0, -1.4], shoulderR: [0, 0, 1.4],
    }, undefined, 0, 1);
    expect(cast(position(root, 'LeftHand'))).toBeGreaterThan(0);
    apply({ shoulderL: [0, 0, 1.3] }, undefined, 0, 1);
    expect(cast(position(root, 'LeftHand'))).toBeGreaterThan(0);
  });

  it('isolates skeletons and colors, freeing only resources owned by the removed actor', () => {
    const a = actor();
    const b = actor();
    const first = surface(a.root);
    const second = surface(b.root);
    const source = surface(model.scene);
    expect(first.skeleton).not.toBe(second.skeleton);
    expect(first.skeleton.bones[0]).not.toBe(source.skeleton.bones[0]);
    expect(first.geometry).toBe(source.geometry);
    const material = first.material;
    a.setColor('#ef4040');
    b.setColor('#195ecf');
    expect(first.material).toBe(material);
    expect(material.color.getHexString()).toBe('ef4040');
    expect(second.material.color.getHexString()).toBe('195ecf');
    const materialDispose = vi.spyOn(material, 'dispose');
    const skeletonDispose = vi.spyOn(first.skeleton, 'dispose');
    const geometryDispose = vi.spyOn(source.geometry, 'dispose');
    const original = snapshot(model.scene);
    a.apply({}, 'run', 0.3, 1);
    b.apply({}, undefined, 0, 1);
    expect(snapshot(a.root)).not.toEqual(original);
    expect(snapshot(model.scene)).toEqual(original);
    expect(snapshot(b.root)).toEqual(original);
    a.dispose();
    a.dispose();
    expect(materialDispose).toHaveBeenCalledTimes(1);
    expect(skeletonDispose).toHaveBeenCalledTimes(1);
    expect(geometryDispose).not.toHaveBeenCalled();
    b.apply({}, 'walk', 0.25, 1);
    expect(snapshot(b.root)).not.toEqual(original);
  });
});
