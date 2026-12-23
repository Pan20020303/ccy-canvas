import * as THREE from 'three';
import { clone as cloneSkeleton } from 'three/examples/jsm/utils/SkeletonUtils.js';
import type { ActorPose } from './DirectorStageNode';

type Joint = keyof ActorPose;

// Match the upper arm before the clavicle, and never match a finger for a wrist.
const bones: Record<Joint, string[]> = {
  torso: ['Spine', 'Spine1', 'Spine2', 'Skeleton_torso_joint_2'],
  head: ['Head', 'Skeleton_neck_joint_2'],
  shoulderL: ['LeftArm', 'arm_L', 'Skeleton_arm_joint_L__4_', 'LeftShoulder'],
  shoulderR: ['RightArm', 'arm_R', 'Skeleton_arm_joint_R', 'RightShoulder'],
  elbowL: ['LeftForeArm', 'forearm_L', 'Skeleton_arm_joint_L__3_'],
  elbowR: ['RightForeArm', 'forearm_R', 'Skeleton_arm_joint_R__2_'],
  hipL: ['LeftUpLeg', 'upper_leg_L', 'thigh_L', 'leg_joint_L_1'],
  hipR: ['RightUpLeg', 'upper_leg_R', 'thigh_R', 'leg_joint_R_1'],
  kneeL: ['LeftLeg', 'lower_leg_L', 'shin_L', 'leg_joint_L_2'],
  kneeR: ['RightLeg', 'lower_leg_R', 'shin_R', 'leg_joint_R_2'],
  wristL: ['LeftHand', 'hand_L', 'Skeleton_arm_joint_L__2_'],
  wristR: ['RightHand', 'hand_R', 'Skeleton_arm_joint_R__3_'],
  ankleL: ['LeftFoot', 'foot_L', 'leg_joint_L_3'],
  ankleR: ['RightFoot', 'foot_R', 'leg_joint_R_3'],
};

function boneName(name: string) {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '').replace(/^mixamorig\d*/, '');
}

/** Track the Xbot sole in the hips' parent space, independent of the
 * actor's world rotation, position and body scale. Only manual leg edits
 * need this correction; native clips include intentional airtime. */
function manualGrounding(hips: THREE.Bone | undefined, byName: Map<string, THREE.Bone>) {
  if (!hips) return;
  const soles = ['left', 'right'].flatMap(side => {
    const ankle = byName.get(side + 'foot');
    const toe = byName.get(side + 'toebase');
    const tip = byName.get(side + 'toeend');
    if (!ankle || !toe || !tip) return [];
    // The model has toe bones but no heel marker. Its heel extends about
    // one third of the ankle-to-ball distance behind the ankle.
    const heel = toe.position.clone();
    heel.z *= -0.35;
    return [{ ankle, heel, tip }];
  });
  if (!soles.length) return;
  const space = hips.parent;
  const point = new THREE.Vector3();
  function height(node: THREE.Object3D) {
    for (let parent: THREE.Object3D | null = node; parent && parent !== space; parent = parent.parent) {
      point.multiply(parent.scale).applyQuaternion(parent.quaternion).add(parent.position);
    }
    return point.y;
  }
  function lowest() {
    let y = Infinity;
    for (const { ankle, heel, tip } of soles) {
      point.copy(heel);
      y = Math.min(y, height(ankle));
      point.set(0, 0, 0);
      y = Math.min(y, height(tip));
    }
    return y;
  }
  const floor = lowest();
  return () => { hips.position.y += floor - lowest(); };
}

export function directorClips(animations: readonly THREE.AnimationClip[]) {
  return animations
    .filter(({ name, duration }) => name && Number.isFinite(duration) && duration > 0)
    .map(({ name, duration }) => ({ name, duration }));
}

export interface DirectorRig {
  root: THREE.Object3D;
  apply(pose: ActorPose, clip: string | undefined, seconds: number, headBoost: number): void;
  setColor(hex: string): void;
  dispose(): void;
}

/** One actor owns the mixer, skeletons and replacement materials. The loader
 * retains ownership of the shared GLB geometry, clips and source materials. */
export function createDirectorRig(scene: THREE.Object3D, animations: readonly THREE.AnimationClip[]): DirectorRig {
  const root = cloneSkeleton(scene);
  root.updateMatrixWorld(true);
  const skeletons = new Set<THREE.Skeleton>();
  const byName = new Map<string, THREE.Bone>();
  const surface = new THREE.MeshStandardMaterial({ roughness: 0.58, metalness: 0.05 });
  const joints = new THREE.MeshStandardMaterial({ roughness: 0.5, metalness: 0.05 });
  root.traverse(obj => {
    if (obj instanceof THREE.Bone) byName.set(boneName(obj.name), obj);
    if (obj instanceof THREE.SkinnedMesh) {
      skeletons.add(obj.skeleton);
      // Raycasts cache the first pose's bounds. Use a generous broad phase
      // in mesh space so raised hands remain selectable after a crouch.
      const sphere = obj.geometry.boundingSphere;
      if (sphere) {
        const bounds = sphere.clone().applyMatrix4(obj.bindMatrix).applyMatrix4(obj.bindMatrixInverse);
        bounds.radius *= 1.35;
        obj.boundingSphere = bounds;
      }
    }
    if (obj instanceof THREE.Mesh) {
      obj.castShadow = true;
      obj.frustumCulled = false;
      obj.material = /joint/i.test(obj.name) || /joint/i.test(obj.material?.name) ? joints : surface;
    }
  });

  if (!byName.size || !skeletons.size) {
    for (const skeleton of skeletons) skeleton.dispose();
    surface.dispose();
    joints.dispose();
    throw new Error('Director mannequin has no usable skinned skeleton');
  }

  function setColor(hex: string) {
    surface.color.set(hex);
    joints.color.copy(surface.color).convertLinearToSRGB().multiplyScalar(0.65).convertSRGBToLinear();
  }
  setColor('#c9ccd1');

  const bindings = (Object.keys(bones) as Joint[]).flatMap(key => {
    for (const alias of bones[key]) {
      const bone = byName.get(boneName(alias));
      if (bone) return [{ key, bone, base: bone.quaternion.clone() }];
    }
    return [];
  });
  const hips = byName.get('hips');
  const ground = manualGrounding(hips, byName);
  const anchor = hips?.position.clone();
  const animatedHips = anchor?.clone();
  const head = bindings.find(binding => binding.key === 'head')?.bone;
  const headScale = head?.scale.clone();
  const mixer = new THREE.AnimationMixer(root);
  const clips = new Map(animations.map(clip => [clip.name, clip]));
  const euler = new THREE.Euler();
  const rotation = new THREE.Quaternion();
  let current: THREE.AnimationAction | undefined;
  let disposed = false;

  function apply(pose: ActorPose, clip: string | undefined, seconds: number, headBoost: number) {
    if (disposed) return;
    // Three skips writes for unchanged tracks. Undo our overlays before
    // sampling so seeking to the same frame cannot accumulate edits.
    for (const { bone, base } of bindings) bone.quaternion.copy(base);
    if (head && headScale) head.scale.copy(headScale);
    if (hips && animatedHips) hips.position.copy(animatedHips);

    const next = clip ? clips.get(clip) : undefined;
    if (next !== current?.getClip()) {
      current?.stop();
      current = next ? mixer.clipAction(next).reset().play() : undefined;
      if (current) current.paused = true;
    }
    if (current && next) {
      // The timeline owns looping. Preserve the exact final frame and allow
      // arbitrary backwards scrubbing without advancing a second clock.
      current.time = THREE.MathUtils.clamp(Number.isFinite(seconds) ? seconds : 0, 0, next.duration);
      mixer.update(0);
    }
    if (hips && anchor && animatedHips) {
      animatedHips.copy(hips.position);
      // Block horizontal root motion without suppressing crouches or strides.
      hips.position.x = anchor.x;
      hips.position.z = anchor.z;
    }
    if (head && headScale) {
      headScale.copy(head.scale);
      if (Number.isFinite(headBoost) && headBoost > 0) head.scale.multiplyScalar(headBoost);
    }
    for (const { key, bone, base } of bindings) {
      base.copy(bone.quaternion);
      const angles = pose[key];
      if (!angles) continue;
      const [x, y, z] = angles;
      // Xbot's T-pose forearms point along ±X. Flex towards +Z using
      // mirrored local Y axes instead of twisting around the forearm.
      if ((key === 'elbowL' || key === 'elbowR') && /^mixamorig/i.test(bone.name)) {
        euler.set(y, key === 'elbowL' ? -x : x, z);
      } else {
        euler.set(x, y, z);
      }
      rotation.setFromEuler(euler);
      // Lift the whole upper arm in shoulder space. Rotating about its
      // animated local X axis would only twist the limb.
      if (current && (key === 'shoulderL' || key === 'shoulderR')) {
        bone.quaternion.premultiply(rotation);
      } else {
        bone.quaternion.multiply(rotation);
      }
    }
    if (!current) ground?.();
    root.updateMatrixWorld(true);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    mixer.stopAllAction();
    mixer.uncacheRoot(root);
    for (const skeleton of skeletons) skeleton.dispose();
    surface.dispose();
    joints.dispose();
  }

  return { root, apply, setColor, dispose };
}
