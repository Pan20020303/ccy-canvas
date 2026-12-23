import type { ActorPose, DirectorStageData } from './DirectorStageNode';

export type ActorTransform = NonNullable<DirectorStageData['characters']>[number];
export const MODEL_URL = import.meta.env.BASE_URL + 'mannequins/xbot.glb';

export const BODY_TYPES: Record<string, { label: string; defaultColor: string; widthMul: number; heightMul: number; headBoost: number }> = {
  'mannequin-standard': { label: '标准素体', defaultColor: '#c9ccd1', widthMul: 1.00, heightMul: 1.00, headBoost: 1.00 },
  'mannequin-female':   { label: '女性素体', defaultColor: '#d3d5d9', widthMul: 0.92, heightMul: 0.96, headBoost: 1.00 },
  'mannequin-child':    { label: '儿童素体', defaultColor: '#d8dadd', widthMul: 0.78, heightMul: 0.72, headBoost: 1.18 },
  'mannequin-sturdy':   { label: '壮实素体', defaultColor: '#bfc2c7', widthMul: 1.14, heightMul: 1.02, headBoost: 0.98 },
  'mannequin-slim':     { label: '纤细素体', defaultColor: '#ced1d5', widthMul: 0.88, heightMul: 1.04, headBoost: 1.00 },
};
export const BODY_TYPE_IDS = Object.keys(BODY_TYPES);
export function bodyTypeOf(assetId: string) {
  return Object.hasOwn(BODY_TYPES, assetId) ? BODY_TYPES[assetId] : BODY_TYPES['mannequin-standard'];
}

export const DEFAULT_POSE: Required<ActorPose> = {
  torso: [0, 0, 0],
  head: [0, 0, 0],
  shoulderL: [0, 0, 0],
  shoulderR: [0, 0, 0],
  elbowL: [0, 0, 0],
  elbowR: [0, 0, 0],
  hipL: [0, 0, 0],
  hipR: [0, 0, 0],
  kneeL: [0, 0, 0],
  kneeR: [0, 0, 0],
  wristL: [0, 0, 0],
  wristR: [0, 0, 0],
  ankleL: [0, 0, 0],
  ankleR: [0, 0, 0],
};

export const DEFAULT_ACTOR: ActorTransform = {
  id: 'actor-default',
  assetId: 'mannequin-standard',
  label: '角色A',
  position: [0, 0, 0],
  rotationY: 0,
  scale: 1,
  // 自然站立(双臂下垂),不是 T-pose —— 数值同 POSE_PRESETS['站立']
  // (它声明在下面,模块顶层引用会 TDZ,这里直接写字面量)。
  pose: { ...DEFAULT_POSE, shoulderL: [0, 0, -1.4], shoulderR: [0, 0, 1.4] },
};

const PI = Math.PI;
const ARMS_DOWN_L: [number, number, number] = [0, 0, -1.4];  // ≈ -80°, 左臂从 T-pose 收到身侧
const ARMS_DOWN_R: [number, number, number] = [0, 0,  1.4];  // 镜像

export const POSE_PRESETS: Record<string, ActorPose> = {
  // 'T型' = bind pose, 双臂水平外伸
  'T型': DEFAULT_POSE,

  // 'L 站立': 自然站立, 双臂垂在身侧
  '站立': {
    ...DEFAULT_POSE,
    shoulderL: ARMS_DOWN_L,
    shoulderR: ARMS_DOWN_R,
  },

  // 行走: 步伐 + 自然摆臂. 全部数值都从 arms-down baseline 起算.
  '行走': {
    ...DEFAULT_POSE,
    shoulderL: [PI / 7, 0, ARMS_DOWN_L[2]],   // 左臂往后摆一点
    shoulderR: [-PI / 7, 0, ARMS_DOWN_R[2]],  // 右臂往前摆一点
    hipL: [-PI / 10, 0, 0],                   // 左腿迈前
    hipR: [PI / 10, 0, 0],                    // 右腿在后
    kneeL: [PI / 14, 0, 0],
  },

  // 跑步: 大幅摆臂 + 大步幅 + 微前倾. 肘部弯曲跑步姿态.
  '跑步': {
    ...DEFAULT_POSE,
    torso: [PI / 14, 0, 0],
    shoulderL: [PI / 3, 0, ARMS_DOWN_L[2]],
    shoulderR: [-PI / 3, 0, ARMS_DOWN_R[2]],
    elbowL: [PI / 2, 0, 0],
    elbowR: [PI / 2, 0, 0],
    hipL: [-PI / 4, 0, 0],
    hipR: [PI / 5, 0, 0],
    kneeL: [PI / 3, 0, 0],
    kneeR: [PI / 7, 0, 0],
  },

  // 坐姿: 髋屈 90°, 膝屈 90°, 双臂垂在身侧
  '坐姿': {
    ...DEFAULT_POSE,
    shoulderL: ARMS_DOWN_L,
    shoulderR: ARMS_DOWN_R,
    hipL: [-PI / 2, 0, 0],
    hipR: [-PI / 2, 0, 0],
    kneeL: [PI / 2, 0, 0],
    kneeR: [PI / 2, 0, 0],
  },

  // 蹲下: 深蹲, 躯干前倾配重, 双臂略前伸保持平衡
  '蹲下': {
    ...DEFAULT_POSE,
    shoulderL: [-1, 0, -1.3], shoulderR: [-1, 0, 1.3],
    torso: [0.45, 0, 0],
    hipL: [-1.65, 0, 0], hipR: [-1.65, 0, 0],
    kneeL: [2.05, 0, 0], kneeR: [2.05, 0, 0],
    ankleL: [-0.4, 0, 0], ankleR: [-0.4, 0, 0],
  },

  // 以下角度按 Xbot 的肩、肘、腕和指尖位置校准。左臂沿 +X，
  // 右臂沿 -X，镜像时肩、肘的 Z 角以及手腕的 Y/Z 角反号。
  '招手': {
    ...DEFAULT_POSE,
    shoulderL: ARMS_DOWN_L,
    shoulderR: [0.18, 0, -0.89],
    elbowR: [0.11, 0, -0.52],
  },
  '举手': {
    ...DEFAULT_POSE,
    shoulderL: ARMS_DOWN_L,
    shoulderR: [0, 0, -1.32],
  },
  '叉腰': {
    ...DEFAULT_POSE,
    shoulderL: [0.22, 0, -0.81], shoulderR: [0.22, 0, 0.81],
    elbowL: [1.69, 0, -0.88], elbowR: [1.69, 0, 0.88],
    wristL: [-1, 0.09, 0.19], wristR: [-1, -0.09, -0.19],
  },
  '思考': {
    ...DEFAULT_POSE,
    shoulderL: ARMS_DOWN_L,
    shoulderR: [-0.64, 0, 1.62],
    elbowR: [2.15, 0, 0.33],
    wristR: [-0.15, 0.89, 0],
    head: [PI / 16, -PI / 16, PI / 22],
  },
  '拍照': {
    ...DEFAULT_POSE,
    shoulderL: [-1.07, 0, -1.17], shoulderR: [-1.07, 0, 1.17],
    elbowL: [1.97, 0, -0.33], elbowR: [1.97, 0, 0.33],
    wristL: [0, -0.09, 0.32], wristR: [0, 0.09, -0.32],
  },
  '指向': {
    ...DEFAULT_POSE,
    shoulderL: ARMS_DOWN_L,
    shoulderR: [-1.57, 0, 1.50],
  },
};
