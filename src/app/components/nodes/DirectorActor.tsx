import React, { Suspense, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import { useGLTF } from '@react-three/drei';
import * as THREE from 'three';
import { bodyTypeOf, DEFAULT_POSE, MODEL_URL, POSE_PRESETS, type ActorTransform } from './director-actors';
import { directorClips, createDirectorRig } from './director-rig';
import { motionTime, TAKE_LENGTH, travelAt, travelClipTime, travelOf, type Clip, type StageClock } from './director-motion';

const PI = Math.PI;

export function StagePlayback({ clock }: { clock: React.MutableRefObject<StageClock> }) {
  useFrame((_, delta) => {
    if (clock.current.playing) clock.current.seconds = (clock.current.seconds + Math.min(delta, 0.1)) % TAKE_LENGTH;
  }, -2);
  return null;
}

type BodyProps = {
  actor: ActorTransform;
  clock: React.MutableRefObject<StageClock>;
  frames: React.MutableRefObject<Set<() => void>>;
  onClips: (clips: Clip[]) => void;
};

function SkinnedBody({actor, clock, frames, onClips, travelGroup}: BodyProps & {
  travelGroup: React.RefObject<THREE.Group | null>;
}) {
  const {scene, animations} = useGLTF(MODEL_URL);
  const clips = useMemo(()=>directorClips(animations),[animations]);
  const body = bodyTypeOf(actor.assetId);
  const group = useRef<THREE.Group>(null);
  const instance = useRef<ReturnType<typeof createDirectorRig> | null>(null);
  useLayoutEffect(() => {
    if (!clips.length) throw new Error('Missing animation clips');
    const parent = group.current!;
    const rig = createDirectorRig(scene, animations);
    instance.current = rig;
    parent.add(rig.root);
    onClips(clips);
    return () => {
      parent.remove(rig.root);
      instance.current = null;
      rig.dispose();
    };
  }, [scene, animations, clips, onClips]);
  const clip = clips.find(c=>c.name===actor.motion?.clip);
  const draw = React.useCallback(() => {
    const { seconds } = clock.current;
    let time = 0;
    const travel = clip && travelOf(actor.motion) ? travelAt(actor, seconds) : undefined;
    travelGroup.current?.position.set(travel?.x ?? 0, 0, travel?.z ?? 0);
    if (actor.motion && clip) {
      if (travel) {
        const depth = body.widthMul * (actor.scaleXYZ?.[2] ?? actor.scale);
        time = travelClipTime(actor.motion, clip.duration, travel.distance, depth);
      } else {
        time = motionTime(actor.motion, clip.duration, seconds);
      }
    }
    instance.current?.apply(actor.pose ?? {}, clip?.name, time, body.headBoost);
  }, [actor, clip, body, clock, travelGroup]);
  useLayoutEffect(() => {
    instance.current?.setColor(actor.color || body.defaultColor);
    draw();
    const callbacks = frames.current;
    callbacks.add(draw);
    return () => { callbacks.delete(draw); };
  },[draw, actor.color, body.defaultColor, frames, scene]);
  const lastTime = useRef(-1);
  useFrame(() => {
    if (clip && lastTime.current !== clock.current.seconds) {
      lastTime.current = clock.current.seconds;
      draw();
    }
  }, -1);
  return <group ref={group} />;
}

class ModelBoundary extends React.Component<React.PropsWithChildren<{onFail:()=>void; fallback:React.ReactNode}>> {
  state = {failed:false};
  static getDerivedStateFromError() { return {failed:true}; }
  componentDidCatch() { this.props.onFail(); }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

// A permanent outer group keeps selection stable as the model loads.
// Body proportions never feed back into a user's transform.
export function DirectorActor({selected, onSelect, labelScale, onFail, ...props}: BodyProps & {
  selected:boolean; onSelect:(id:string,obj:THREE.Object3D)=>void; labelScale:number; onFail:()=>void;
}) {
  const {actor} = props;
  const body = bodyTypeOf(actor.assetId);
  const group = useRef<THREE.Group>(null);
  // The gizmo edits the inner anchor. Its parent carries just the sampled
  // world-space offset, which readTransform must never save to the actor.
  const travelGroup = useRef<THREE.Group>(null);
  const travel = travelOf(actor.motion);
  const offset = travelAt(actor, props.clock.current.seconds);
  const fallback = <StaticBody actor={actor}/>;
  return <>
    {selected && travel && travel.distance > 0 && <group name="stage-helper-travel"
      position={[actor.position[0], actor.position[1] + 0.01, actor.position[2]]} rotation={[0, actor.rotation?.[1] ?? actor.rotationY, 0]}>
      <mesh position={[0, 0, travel.distance / 2]} rotation={[-PI/2, 0, 0]} raycast={() => null}>
        <planeGeometry args={[0.025, travel.distance]} />
        <meshBasicMaterial color="#c4b5fd" side={THREE.DoubleSide} />
      </mesh>
      <mesh position={[0, 0, travel.distance]} rotation={[-PI/2, 0, 0]} raycast={() => null}>
        <ringGeometry args={[0.12, 0.15, 24]} />
        <meshBasicMaterial color="#c4b5fd" side={THREE.DoubleSide} />
      </mesh>
    </group>}
    <group ref={travelGroup} position={[offset.x,0,offset.z]}>
      <group ref={group} name={'stage-actor-'+actor.id} position={actor.position}
        rotation={actor.rotation ?? [0,actor.rotationY,0]} scale={actor.scaleXYZ ?? actor.scale}
        onClick={event=>{event.stopPropagation(); if(group.current)onSelect(actor.id,group.current)}}>
        <group scale={[body.widthMul,body.heightMul,body.widthMul]}>
          <ModelBoundary fallback={fallback} onFail={onFail}>
            <Suspense fallback={fallback}><SkinnedBody {...props} travelGroup={travelGroup}/></Suspense>
          </ModelBoundary>
        </group>
        <mesh name="stage-helper-ring" position={[0,0.004,0]} rotation={[-PI/2,0,0]}>
          <ringGeometry args={selected ? [0.23,0.26,48] : [0.22,0.23,48]}/>
          <meshBasicMaterial color={selected?'#c4b5fd':'#a78bfa'} transparent opacity={selected?0.95:0.45} side={THREE.DoubleSide}/>
        </mesh>
        <Billboard text={actor.label} position={[0,2.1*body.heightMul,0]} scale={labelScale}/>
      </group>
    </group>
  </>;
}

/** 文字浮标 —— 永远朝向相机. scale ≤ 0 表示隐藏(标签设置里的开关/字号都走它). */
export function Billboard({ text, position, scale = 1 }: { text: string; position: [number, number, number]; scale?: number }) {
  const texture = useMemo(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 256;
    canvas.height = 64;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = 'rgba(0,0,0,0)';
    ctx.fillRect(0, 0, 256, 64);
    ctx.fillStyle = '#f0f0f0';
    ctx.font = '600 28px Inter, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, 128, 32);
    const tex = new THREE.CanvasTexture(canvas);
    tex.needsUpdate = true;
    return tex;
  }, [text]);
  useEffect(() => () => texture.dispose(), [texture]);
  if (scale <= 0) return null;
  return (
    <sprite name="stage-helper-label" position={position} scale={[0.45 * scale, 0.11 * scale, 1]}>
      <spriteMaterial map={texture} transparent depthTest={false} />
    </sprite>
  );
}

/** Hex 颜色 +/- 亮度. amount 在 [-1, 1] 之间. 用于从用户选的 actor.color
 *  自动派生关节深色和高光浅色,避免再让用户挑两次. */
function shadeColor(hex: string, amount: number): string {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return hex;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  const mix = (c: number) => Math.max(0, Math.min(255, Math.round(c + 255 * amount)));
  const toHex = (n: number) => n.toString(16).padStart(2, '0');
  return `#${toHex(mix(r))}${toHex(mix(g))}${toHex(mix(b))}`;
}

function StaticBody({ actor }: {actor:ActorTransform}) {
  const p = { ...DEFAULT_POSE, ...(actor.motion ? POSE_PRESETS['站立'] : actor.pose) };
  // ★ 基准换算 ★ 预设/滑杆的数值约定沿用 Mixamo T-pose 基准(shoulder z
  // ∓1.4 = 双臂下垂、elbow x>0 = 屈肘)。程序化素体的建模 rest 是「双臂
  // 自然下垂、手臂沿 -Y」,肩部零点和旋向都不同 —— 在应用层换算一次,让
  // 同一份预设在数据层语义不变(2026-07 反馈:站立在素体上显示成 T-pose)。
  const shL: [number, number, number] = [p.shoulderL[0], p.shoulderL[1], -(p.shoulderL[2] + 1.4)];
  const shR: [number, number, number] = [p.shoulderR[0], p.shoulderR[1], -(p.shoulderR[2] - 1.4)];
  const elL: [number, number, number] = [-p.elbowL[0], p.elbowL[1], p.elbowL[2]];
  const elR: [number, number, number] = [-p.elbowR[0], p.elbowR[1], p.elbowR[2]];
  // 体型 → 内部比例 (宽 / 高 / 头大小放大系数). 这是相对 actor.scale 之上
  // 再叠加的一层 "形态调整",让女性 / 儿童 / 壮实 / 纤细看起来不像同一
  // 个人盖印章.
  const bt = bodyTypeOf(actor.assetId);
  const bodyColor = actor.color || bt.defaultColor;
  const bodyColorDeep = shadeColor(bodyColor, -0.12);
  const bodyColorLight = shadeColor(bodyColor, 0.08);

  return (
    <group>
      {/* 髋部根 (y=0.92 是站立髋高度) —— 比例参考真人 7.5 头身, 用胶囊
          / 球关节 / 锥型四肢替换原始的纯柱体, 更接近木质艺用人偶. */}
      <group position={[0, 0.92, 0]}>
        {/* 髋盆 —— 上窄下宽倒梯形, 用胶囊侧面观更自然 */}
        <mesh castShadow>
          <capsuleGeometry args={[0.13, 0.08, 6, 16]} />
          <meshStandardMaterial color={bodyColorDeep} roughness={0.6} metalness={0.05} />
        </mesh>

        {/* 躯干 (relative to pelvis top) */}
        <group position={[0, 0.08, 0]} rotation={p.torso}>
          {/* 腰部窄 → 胸部宽: 用两段叠加做沙漏腰线 */}
          <mesh position={[0, 0.04, 0]} castShadow>
            <capsuleGeometry args={[0.12, 0.06, 6, 16]} />
            <meshStandardMaterial color={bodyColorDeep} roughness={0.6} />
          </mesh>
          {/* 上胸 —— 一整段平滑胶囊, 不再叠加胸肌/腹肌/锁骨小球.
              所有"肌肉块"用堆球的方式都会出现"贴疙瘩"感, 体型靠 light
              + rim 光的明暗去暗示, 而不是几何凸起. */}
          <mesh position={[0, 0.2, 0]} castShadow>
            <capsuleGeometry args={[0.155, 0.18, 8, 20]} />
            <meshStandardMaterial color={bodyColor} roughness={0.5} />
          </mesh>

          {/* 颈+头 */}
          <group position={[0, 0.34, 0]}>
            <mesh position={[0, 0.04, 0]} castShadow>
              <cylinderGeometry args={[0.048, 0.058, 0.08, 16]} />
              <meshStandardMaterial color={bodyColorLight} roughness={0.5} />
            </mesh>
            <group position={[0, 0.08, 0]} rotation={p.head} scale={bt.headBoost}>
              {/* 头 —— 蛋形 (Y 拉长 18%) 比正球更像人头. headBoost > 1
                  时整个头节点都放大,儿童素体看起来头大身小. */}
              <mesh position={[0, 0.13, 0]} castShadow scale={[1, 1.18, 1]}>
                <sphereGeometry args={[0.115, 24, 24]} />
                <meshStandardMaterial color={bodyColorLight} roughness={0.5} />
              </mesh>
              {/* 下颌微微外凸, 让侧面有人脸形状 */}
              <mesh position={[0, 0.05, 0.025]} castShadow>
                <sphereGeometry args={[0.075, 16, 16]} />
                <meshStandardMaterial color={bodyColorLight} roughness={0.5} />
              </mesh>
            </group>
          </group>

          {/* 左肩 + 左臂 —— 单段上臂胶囊 (无凸起肌肉) + 肘关节球 + 前臂
              + 手. 主体用 capsule 而非 cylinder, 两端自然圆润. */}
          <group position={[-0.18, 0.22, 0]} rotation={shL}>
            {/* 三角肌大球 */}
            <mesh castShadow scale={[1.15, 1, 1.05]}>
              <sphereGeometry args={[0.062, 16, 16]} />
              <meshStandardMaterial color={bodyColor} roughness={0.5} />
            </mesh>
            {/* 上臂 —— capsule 比 cylinder 更连贯 */}
            <mesh position={[0, -0.19, 0]} castShadow>
              <capsuleGeometry args={[0.045, 0.28, 6, 16]} />
              <meshStandardMaterial color={bodyColor} roughness={0.55} />
            </mesh>
            <group position={[0, -0.36, 0]} rotation={elL}>
              <mesh castShadow>
                <sphereGeometry args={[0.04, 14, 14]} />
                <meshStandardMaterial color={bodyColor} roughness={0.5} />
              </mesh>
              {/* 前臂 capsule —— 略细于上臂 */}
              <mesh position={[0, -0.17, 0]} castShadow>
                <capsuleGeometry args={[0.037, 0.24, 6, 16]} />
                <meshStandardMaterial color={bodyColor} roughness={0.55} />
              </mesh>
              {/* 手 —— 腕关节枢轴 + 手掌 + 拇指 */}
              <group position={[0, -0.36, 0]} rotation={p.wristL}>
                <mesh castShadow scale={[1, 1.5, 0.5]}>
                  <sphereGeometry args={[0.044, 16, 16]} />
                  <meshStandardMaterial color={bodyColorLight} roughness={0.55} />
                </mesh>
                <mesh position={[0.025, -0.015, 0]} castShadow scale={[1.3, 0.9, 0.55]}>
                  <sphereGeometry args={[0.02, 10, 10]} />
                  <meshStandardMaterial color={bodyColorLight} roughness={0.55} />
                </mesh>
              </group>
            </group>
          </group>

          {/* 右肩 + 右臂 (镜像) */}
          <group position={[0.18, 0.22, 0]} rotation={shR}>
            <mesh castShadow scale={[1.15, 1, 1.05]}>
              <sphereGeometry args={[0.062, 16, 16]} />
              <meshStandardMaterial color={bodyColor} roughness={0.5} />
            </mesh>
            <mesh position={[0, -0.19, 0]} castShadow>
              <capsuleGeometry args={[0.045, 0.28, 6, 16]} />
              <meshStandardMaterial color={bodyColor} roughness={0.55} />
            </mesh>
            <group position={[0, -0.36, 0]} rotation={elR}>
              <mesh castShadow>
                <sphereGeometry args={[0.04, 14, 14]} />
                <meshStandardMaterial color={bodyColor} roughness={0.5} />
              </mesh>
              <mesh position={[0, -0.17, 0]} castShadow>
                <capsuleGeometry args={[0.037, 0.24, 6, 16]} />
                <meshStandardMaterial color={bodyColor} roughness={0.55} />
              </mesh>
              <group position={[0, -0.36, 0]} rotation={p.wristR}>
                <mesh castShadow scale={[1, 1.5, 0.5]}>
                  <sphereGeometry args={[0.044, 16, 16]} />
                  <meshStandardMaterial color={bodyColorLight} roughness={0.55} />
                </mesh>
                <mesh position={[-0.025, -0.015, 0]} castShadow scale={[1.3, 0.9, 0.55]}>
                  <sphereGeometry args={[0.02, 10, 10]} />
                  <meshStandardMaterial color={bodyColorLight} roughness={0.55} />
                </mesh>
              </group>
            </group>
          </group>
        </group>

        {/* 左髋 + 左腿 —— 平滑 capsule, 没有股四头/腿肚等凸起小球 */}
        <group position={[-0.08, -0.04, 0]} rotation={p.hipL}>
          <mesh castShadow scale={[1.05, 1, 1.05]}>
            <sphereGeometry args={[0.07, 16, 16]} />
            <meshStandardMaterial color={bodyColor} roughness={0.5} />
          </mesh>
          {/* 大腿 capsule —— 全长 0.5 含两端 cap */}
          <mesh position={[0, -0.26, 0]} castShadow>
            <capsuleGeometry args={[0.06, 0.4, 6, 16]} />
            <meshStandardMaterial color={bodyColor} roughness={0.55} />
          </mesh>
          <group position={[0, -0.5, 0]} rotation={p.kneeL}>
            <mesh castShadow>
              <sphereGeometry args={[0.052, 14, 14]} />
              <meshStandardMaterial color={bodyColor} roughness={0.5} />
            </mesh>
            {/* 小腿 capsule —— 略细 */}
            <mesh position={[0, -0.17, 0]} castShadow>
              <capsuleGeometry args={[0.046, 0.24, 6, 16]} />
              <meshStandardMaterial color={bodyColor} roughness={0.55} />
            </mesh>
            {/* 脚 —— 踝关节枢轴 + 脚跟球 + 脚掌长椭球 */}
            <group position={[0, -0.32, 0]} rotation={p.ankleL}>
              <mesh position={[0, -0.005, -0.02]} castShadow>
                <sphereGeometry args={[0.045, 14, 14]} />
                <meshStandardMaterial color={bodyColorDeep} roughness={0.6} />
              </mesh>
              <mesh position={[0, -0.015, 0.075]} castShadow scale={[1.05, 0.45, 2.1]}>
                <sphereGeometry args={[0.055, 16, 16]} />
                <meshStandardMaterial color={bodyColorDeep} roughness={0.6} />
              </mesh>
            </group>
          </group>
        </group>

        {/* 右髋 + 右腿 (镜像) */}
        <group position={[0.08, -0.04, 0]} rotation={p.hipR}>
          <mesh castShadow scale={[1.05, 1, 1.05]}>
            <sphereGeometry args={[0.07, 16, 16]} />
            <meshStandardMaterial color={bodyColor} roughness={0.5} />
          </mesh>
          <mesh position={[0, -0.26, 0]} castShadow>
            <capsuleGeometry args={[0.06, 0.4, 6, 16]} />
            <meshStandardMaterial color={bodyColor} roughness={0.55} />
          </mesh>
          <group position={[0, -0.5, 0]} rotation={p.kneeR}>
            <mesh castShadow>
              <sphereGeometry args={[0.052, 14, 14]} />
              <meshStandardMaterial color={bodyColor} roughness={0.5} />
            </mesh>
            <mesh position={[0, -0.17, 0]} castShadow>
              <capsuleGeometry args={[0.046, 0.24, 6, 16]} />
              <meshStandardMaterial color={bodyColor} roughness={0.55} />
            </mesh>
            <group position={[0, -0.32, 0]} rotation={p.ankleR}>
              <mesh position={[0, -0.005, -0.02]} castShadow>
                <sphereGeometry args={[0.045, 14, 14]} />
                <meshStandardMaterial color={bodyColorDeep} roughness={0.6} />
              </mesh>
              <mesh position={[0, -0.015, 0.075]} castShadow scale={[1.05, 0.45, 2.1]}>
                <sphereGeometry args={[0.055, 16, 16]} />
                <meshStandardMaterial color={bodyColorDeep} roughness={0.6} />
              </mesh>
            </group>
          </group>
        </group>
      </group>

    </group>
  );
}
