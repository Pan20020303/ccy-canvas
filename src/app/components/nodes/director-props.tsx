import { forwardRef, useImperativeHandle, useRef } from 'react';
import type { ThreeEvent } from '@react-three/fiber';
import * as THREE from 'three';

/**
 * 导演台道具库 —— 全部程序化 three.js 基元拼装（零外部资源，不增打包体积）。
 * 与素体同一套交互约定：点击选中、TransformControls 变换、脚下指示圈。
 * 配色走低饱和石墨灰 + 少量哑光材质色（木/叶/玻璃），贴合参考的近黑舞台。
 */

export type PropTransform = {
  id: string;
  /** PROP_DEFS 里的 id，如 'chair' / 'table-square' / 'tree-small'。 */
  assetId: string;
  label: string;
  position: [number, number, number];
  rotationY: number;
  scale: number;
  rotation?: [number, number, number];
  scaleXYZ?: [number, number, number];
};

// Preserve local +X for existing vehicle transforms. Other directional props
// and actors face +Z. AI facing is converted at import, never on scene load.
export const PROP_DEFS: { id: string; zh: string; en: string; forwardYaw?: number }[] = [
  { id: 'chair', zh: '椅子', en: 'Chair' },
  { id: 'table-square', zh: '方桌', en: 'Square table' },
  { id: 'table-round', zh: '圆桌', en: 'Round table' },
  { id: 'sofa', zh: '沙发', en: 'Sofa' },
  { id: 'bed', zh: '双人床', en: 'Double bed' },
  { id: 'floor-lamp', zh: '落地灯', en: 'Floor lamp' },
  { id: 'door-frame', zh: '门框', en: 'Open doorway' },
  { id: 'window-wall', zh: '窗墙', en: 'Window wall' },
  { id: 'wall-2m', zh: '墙段 2m', en: 'Wall 2m' },
  { id: 'wall-3m', zh: '墙段 3m', en: 'Wall 3m' },
  { id: 'column', zh: '柱子', en: 'Column' },
  { id: 'stairs', zh: '楼梯段', en: 'Stairs' },
  { id: 'tree-small', zh: '小树', en: 'Small tree' },
  { id: 'tree-big', zh: '大树', en: 'Big tree' },
  { id: 'rock', zh: '石头', en: 'Rock' },
  { id: 'bush', zh: '灌木', en: 'Bush' },
  { id: 'car', zh: '轿车', en: 'Car', forwardYaw: Math.PI / 2 },
  { id: 'bicycle', zh: '自行车', en: 'Bicycle', forwardYaw: Math.PI / 2 },
  { id: 'streetlamp', zh: '路灯', en: 'Street lamp' },
  { id: 'bench', zh: '长椅', en: 'Bench' },
  { id: 'trashbin', zh: '垃圾桶', en: 'Trash bin' },
  { id: 'arrow', zh: '方向箭头', en: 'Arrow marker' },
];

export function propDefOf(assetId: string) {
  return PROP_DEFS.find((d) => d.id === assetId) ?? PROP_DEFS.find((d) => d.id === 'rock')!;
}

// 低饱和舞台配色。
const C = {
  body: '#8f959d',      // 主体灰
  deep: '#6b7077',      // 深灰（腿/底座）
  light: '#aab0b8',     // 亮灰（台面）
  wood: '#8a7f6f',      // 哑光木
  leaf: '#5c7360',      // 去饱和叶绿
  trunk: '#6e604f',     // 树干
  glass: '#39434f',     // 车窗
  metal: '#7d838c',     // 金属杆件
  lamp: '#e8e2cf',      // 灯头暖白
  arrow: '#c9ced6',     // 地面箭头
};

function Mat({ color, roughness = 0.6 }: { color: string; roughness?: number }) {
  return <meshStandardMaterial color={color} roughness={roughness} metalness={0.05} />;
}

type Vec3 = [number, number, number];

function Block({ at, size, color, name }: { at: Vec3; size: Vec3; color: string; name?: string }) {
  return <mesh position={at} castShadow receiveShadow name={name}>
    <boxGeometry args={size} />
    <Mat color={color} />
  </mesh>;
}

function Rod({ from, to, radius = 0.018, color = C.metal }: { from: Vec3; to: Vec3; radius?: number; color?: string }) {
  const a = new THREE.Vector3(...from), b = new THREE.Vector3(...to);
  const direction = b.clone().sub(a);
  const length = direction.length();
  const rotation = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), direction.normalize());
  return <mesh position={a.lerp(b, 0.5)} quaternion={rotation} castShadow>
    <cylinderGeometry args={[radius, radius, length, 8]} />
    <Mat color={color} />
  </mesh>;
}

/* ─── 家具 ──────────────────────────────────────────────────────────── */

function Chair() {
  const leg = (x: number, z: number) => (
    <mesh key={`${x}${z}`} position={[x, 0.225, z]} castShadow>
      <boxGeometry args={[0.04, 0.45, 0.04]} />
      <Mat color={C.deep} />
    </mesh>
  );
  return (
    <group>
      {leg(-0.19, -0.19)}{leg(0.19, -0.19)}{leg(-0.19, 0.19)}{leg(0.19, 0.19)}
      <mesh position={[0, 0.47, 0]} castShadow>
        <boxGeometry args={[0.46, 0.05, 0.46]} />
        <Mat color={C.wood} />
      </mesh>
      {[-0.19, 0.19].map((x) => <Rod key={x} from={[x, 0.47, -0.19]} to={[x, 0.94, -0.265]} color={C.deep} />)}
      <mesh position={[0, 0.836, -0.25]} rotation={[-0.16, 0, 0]} castShadow>
        <boxGeometry args={[0.46, 0.215, 0.045]} />
        <Mat color={C.wood} />
      </mesh>
    </group>
  );
}

function TableSquare() {
  const leg = (x: number, z: number) => (
    <mesh key={`${x}${z}`} position={[x, 0.36, z]} castShadow>
      <boxGeometry args={[0.06, 0.72, 0.06]} />
      <Mat color={C.deep} />
    </mesh>
  );
  return (
    <group>
      {leg(-0.54, -0.34)}{leg(0.54, -0.34)}{leg(-0.54, 0.34)}{leg(0.54, 0.34)}
      <mesh position={[0, 0.75, 0]} castShadow>
        <boxGeometry args={[1.2, 0.06, 0.8]} />
        <Mat color={C.light} roughness={0.5} />
      </mesh>
    </group>
  );
}

function TableRound() {
  return (
    <group>
      <mesh position={[0, 0.04, 0]} castShadow>
        <cylinderGeometry args={[0.28, 0.32, 0.08, 24]} />
        <Mat color={C.deep} />
      </mesh>
      <mesh position={[0, 0.4, 0]} castShadow>
        <cylinderGeometry args={[0.05, 0.05, 0.7, 16]} />
        <Mat color={C.deep} />
      </mesh>
      <mesh position={[0, 0.77, 0]} castShadow>
        <cylinderGeometry args={[0.5, 0.5, 0.05, 32]} />
        <Mat color={C.light} roughness={0.5} />
      </mesh>
    </group>
  );
}

function Sofa() {
  return (
    <group>
      <Block at={[0, 0.06, 0]} size={[1.65, 0.12, 0.71]} color={C.glass} />
      <Block at={[0, 0.21, 0]} size={[1.84, 0.18, 0.85]} color={C.deep} />
      {[-1, 1].map((side) => <group key={side}>
        <Block at={[side * 0.835, 0.475, 0]} size={[0.17, 0.35, 0.85]} color={C.body} />
        <Block at={[side * 0.375, 0.375, 0.09]} size={[0.737, 0.15, 0.67]} color={C.light} />
        <mesh position={[side * 0.375, 0.59, -0.327]} rotation={[-0.12, 0, 0]} castShadow>
          <boxGeometry args={[0.74, 0.59, 0.2]} />
          <Mat color={C.body} />
        </mesh>
      </group>)}
    </group>
  );
}

function Bed() {
  return <group>
    <Block at={[0, 0.15, 0]} size={[1.53, 0.3, 1.94]} color={C.wood} />
    <Block at={[0, 0.398, 0]} size={[1.6, 0.2, 2]} color="#d6d3cd" />
    <Block at={[0, 0.49, -1.05]} size={[1.68, 0.98, 0.1]} color={C.wood} />
    <Block at={[0, 0.515, 0.29]} size={[1.62, 0.09, 1.43]} color="#7a9099" />
    <Block at={[0, 0.568, -0.34]} size={[1.625, 0.03, 0.17]} color="#a2b3b6" />
    {[-0.39, 0.39].map((x) => <mesh key={x} position={[x, 0.555, -0.715]} scale={[0.36, 0.11, 0.225]} castShadow>
      <sphereGeometry args={[1, 16, 10]} />
      <Mat color="#eae6df" roughness={0.9} />
    </mesh>)}
  </group>;
}

function FloorLamp() {
  return <group>
    <mesh position={[0, 0.025, 0]} castShadow>
      <cylinderGeometry args={[0.16, 0.19, 0.05, 24]} />
      <Mat color={C.deep} />
    </mesh>
    <Rod from={[0, 0.05, 0]} to={[0, 1.51, 0]} radius={0.021} />
    <mesh position={[0, 1.52, 0]}>
      <sphereGeometry args={[0.07, 12, 8]} />
      <meshStandardMaterial color={C.lamp} emissive="#ffdb94" emissiveIntensity={0.7} />
    </mesh>
    <mesh position={[0, 1.54, 0]} castShadow>
      <cylinderGeometry args={[0.165, 0.275, 0.34, 24, 1, true]} />
      <meshStandardMaterial color="#ead6b2" side={THREE.DoubleSide} emissive="#d7944a" emissiveIntensity={0.22} />
    </mesh>
  </group>;
}

/* ─── 建筑 ──────────────────────────────────────────────────────────── */

function DoorFrame() {
  return <group>
    {[-0.5, 0.5].map((x) => <Block key={x} at={[x, 1.05, 0]} size={[0.1, 2.1, 0.16]} color={C.wood} />)}
    <Block at={[0, 2.15, 0]} size={[1.1, 0.1, 0.16]} color={C.wood} />
    <Block at={[0, 2.4, 0]} size={[1.1, 0.4, 0.12]} color={C.body} />
  </group>;
}

function WindowWall() {
  // Model an actual opening for reverse angles and framing through the glass.
  return <group>
    <Block at={[0, 0.43, 0]} size={[2.4, 0.86, 0.12]} color={C.body} />
    <Block at={[0, 2.43, 0]} size={[2.4, 0.34, 0.12]} color={C.body} />
    {[-1, 1].map((side) => <group key={side}>
      <Block at={[side * 1.05, 1.56, 0]} size={[0.3, 1.4, 0.12]} color={C.body} />
      <Block at={[side * 0.865, 1.56, 0]} size={[0.07, 1.4, 0.14]} color={C.deep} />
    </group>)}
    <Block at={[0, 0.89, 0.02]} size={[1.95, 0.06, 0.23]} color={C.wood} />
    <Block at={[0, 2.23, 0]} size={[1.66, 0.06, 0.14]} color={C.deep} />
    <Block at={[0, 1.56, 0]} size={[0.045, 1.28, 0.07]} color={C.deep} />
    <Block at={[0, 1.88, 0]} size={[1.66, 0.045, 0.07]} color={C.deep} />
  </group>;
}

function Wall({ width }: { width: number }) {
  return (
    <mesh position={[0, 1.3, 0]} castShadow>
      <boxGeometry args={[width, 2.6, 0.12]} />
      <Mat color={C.body} roughness={0.75} />
    </mesh>
  );
}

function Column() {
  return (
    <group>
      <mesh position={[0, 0.06, 0]} castShadow>
        <boxGeometry args={[0.52, 0.12, 0.52]} />
        <Mat color={C.deep} />
      </mesh>
      <mesh position={[0, 1.4, 0]} castShadow>
        <cylinderGeometry args={[0.18, 0.2, 2.68, 20]} />
        <Mat color={C.body} roughness={0.7} />
      </mesh>
      <mesh position={[0, 2.76, 0]} castShadow>
        <boxGeometry args={[0.52, 0.12, 0.52]} />
        <Mat color={C.deep} />
      </mesh>
    </group>
  );
}

function Stairs() {
  const steps = 6;
  return (
    <group>
      {Array.from({ length: steps }, (_, i) => (
        <mesh key={i} position={[0, (i + 1) * 0.09, -i * 0.28]} castShadow receiveShadow>
          <boxGeometry args={[1.2, (i + 1) * 0.18, 0.28]} />
          <Mat color={C.body} roughness={0.7} />
        </mesh>
      ))}
    </group>
  );
}

/* ─── 自然 ──────────────────────────────────────────────────────────── */

function TreeSmall() {
  return (
    <group>
      <mesh position={[0, 0.5, 0]} castShadow>
        <cylinderGeometry args={[0.05, 0.08, 1.0, 10]} />
        <Mat color={C.trunk} roughness={0.8} />
      </mesh>
      <mesh position={[0, 1.45, 0]} castShadow>
        <coneGeometry args={[0.55, 1.5, 12]} />
        <Mat color={C.leaf} roughness={0.8} />
      </mesh>
    </group>
  );
}

function TreeBig() {
  return (
    <group>
      <mesh position={[0, 1.1, 0]} castShadow>
        <cylinderGeometry args={[0.11, 0.18, 2.2, 12]} />
        <Mat color={C.trunk} roughness={0.8} />
      </mesh>
      <mesh position={[0, 2.7, 0]} castShadow scale={[1, 0.9, 1]}>
        <sphereGeometry args={[1.0, 16, 14]} />
        <Mat color={C.leaf} roughness={0.85} />
      </mesh>
      <mesh position={[-0.6, 2.2, 0.25]} castShadow>
        <sphereGeometry args={[0.55, 14, 12]} />
        <Mat color={C.leaf} roughness={0.85} />
      </mesh>
      <mesh position={[0.55, 2.3, -0.3]} castShadow>
        <sphereGeometry args={[0.6, 14, 12]} />
        <Mat color={C.leaf} roughness={0.85} />
      </mesh>
    </group>
  );
}

function Rock() {
  return (
    <mesh position={[0, 0.24522, 0]} castShadow scale={[1.2, 0.75, 1]} rotation={[0, 0.6, 0]}>
      <dodecahedronGeometry args={[0.35, 0]} />
      <Mat color={C.deep} roughness={0.9} />
    </mesh>
  );
}

function Bush() {
  return (
    <group>
      <mesh position={[0, 0.28, 0]} castShadow scale={[1.2, 0.85, 1]}>
        <sphereGeometry args={[0.32, 14, 12]} />
        <Mat color={C.leaf} roughness={0.9} />
      </mesh>
      <mesh position={[-0.28, 0.22, 0.1]} castShadow>
        <sphereGeometry args={[0.22, 12, 10]} />
        <Mat color={C.leaf} roughness={0.9} />
      </mesh>
      <mesh position={[0.26, 0.24, -0.08]} castShadow>
        <sphereGeometry args={[0.24, 12, 10]} />
        <Mat color={C.leaf} roughness={0.9} />
      </mesh>
    </group>
  );
}

/* ─── 交通 / 街道 ───────────────────────────────────────────────────── */

function Car() {
  const wheel = (x: number, z: number) => (
    <group key={`${x}/${z}`} position={[x, 0.315, z]} rotation={[Math.PI / 2, 0, 0]}>
      <mesh castShadow>
        <cylinderGeometry args={[0.315, 0.315, 0.22, 24]} />
        <Mat color="#292d33" roughness={0.9} />
      </mesh>
      <mesh>
        <cylinderGeometry args={[0.205, 0.205, 0.23, 16]} />
        <Mat color={C.metal} />
      </mesh>
    </group>
  );
  return <group>
    <Block at={[0, 0.59, 0]} size={[4.2, 0.52, 1.75]} color={C.body} />
    <Block at={[-0.14, 1.105, 0]} size={[1.95, 0.52, 1.59]} color={C.glass} />
    <Block at={[-0.14, 1.385, 0]} size={[1.95, 0.05, 1.63]} color={C.body} />
    {[-1, 1].map((side) => <group key={side}>
      <mesh position={[-0.14 + side * 1.145, 1.094, 0]} rotation={[0, 0, side * 0.62]} castShadow>
        <boxGeometry args={[0.056, 0.66, 1.59]} />
        <Mat color={C.glass} roughness={0.25} />
      </mesh>
      <Block at={[-0.14, 1.1, side * 0.8]} size={[0.084, 0.53, 0.035]} color={C.deep} />
      <Block at={[2.102, 0.7, side * 0.58]} size={[0.03, 0.13, 0.46]} color={C.lamp} name="headlamp" />
      <Block at={[-2.102, 0.68, side * 0.62]} size={[0.03, 0.15, 0.39]} color="#a94b44" />
    </group>)}
    <Block at={[2.106, 0.505, 0]} size={[0.022, 0.155, 0.9]} color={C.glass} />
    {wheel(-1.35, 0.85)}{wheel(1.35, 0.85)}{wheel(-1.35, -0.85)}{wheel(1.35, -0.85)}
  </group>;
}

function Bicycle() {
  const wheel = (x: number) => <group key={x} position={[x, 0.345, 0]}>
    <mesh castShadow>
      <torusGeometry args={[0.32, 0.025, 8, 32]} />
      <Mat color="#30373e" roughness={0.8} />
    </mesh>
    {[0, Math.PI / 3, -Math.PI / 3].map((angle) => (
      <group key={angle} rotation={[0, 0, angle]}>
        <Rod from={[0, -0.32, 0]} to={[0, 0.32, 0]} radius={0.005} />
      </group>
    ))}
  </group>;
  const rear: Vec3 = [-0.52, 0.345, 0], front: Vec3 = [0.52, 0.345, 0];
  const crank: Vec3 = [-0.09, 0.29, 0], seat: Vec3 = [-0.24, 0.8, 0], stem: Vec3 = [0.35, 0.815, 0];
  return <group>
    {wheel(rear[0])}{wheel(front[0])}
    <Rod from={rear} to={seat} />
    <Rod from={rear} to={crank} />
    <Rod from={crank} to={seat} />
    <Rod from={seat} to={stem} />
    <Rod from={crank} to={stem} />
    <Rod from={stem} to={front} />
    <Rod from={stem} to={[0.32, 1.01, 0]} />
    <Rod from={[0.32, 1.01, -0.265]} to={[0.32, 1.01, 0.265]} color={C.glass} />
    <Rod from={seat} to={[-0.265, 0.92, 0]} />
    <mesh position={[-0.265, 0.92, 0]} castShadow scale={[1.6, 0.5, 1]}>
      <sphereGeometry args={[0.07, 12, 10]} />
      <Mat color="#2c3138" />
    </mesh>
    <mesh position={crank} rotation={[Math.PI / 2, 0, 0]}>
      <cylinderGeometry args={[0.094, 0.094, 0.042, 16]} />
      <Mat color={C.deep} />
    </mesh>
  </group>;
}

function StreetLamp() {
  return (
    <group>
      <mesh position={[0, 0.04, 0]} castShadow>
        <cylinderGeometry args={[0.16, 0.2, 0.08, 16]} />
        <Mat color={C.deep} />
      </mesh>
      <mesh position={[0, 1.8, 0]} castShadow>
        <cylinderGeometry args={[0.045, 0.06, 3.6, 12]} />
        <Mat color={C.metal} roughness={0.5} />
      </mesh>
      <mesh position={[0.3, 3.58, 0]} rotation={[0, 0, 1.57]} castShadow>
        <cylinderGeometry args={[0.035, 0.035, 0.6, 10]} />
        <Mat color={C.metal} roughness={0.5} />
      </mesh>
      <mesh position={[0.6, 3.5, 0]} castShadow>
        <boxGeometry args={[0.28, 0.12, 0.18]} />
        <meshStandardMaterial color={C.lamp} roughness={0.4} emissive={C.lamp} emissiveIntensity={0.35} />
      </mesh>
    </group>
  );
}

function Bench() {
  const leg = (x: number) => (
    <mesh key={x} position={[x, 0.2, 0]} castShadow>
      <boxGeometry args={[0.05, 0.4, 0.5]} />
      <Mat color={C.deep} />
    </mesh>
  );
  return (
    <group>
      {leg(-0.7)}{leg(0.7)}
      {[-0.7, 0.7].map((x) => <Rod key={x} from={[x, 0.32, -0.18]} to={[x, 0.8, -0.26]} color={C.deep} radius={0.023} />)}
      {[-0.14, 0, 0.14].map((z) => (
        <mesh key={z} position={[0, 0.42, z]} castShadow>
          <boxGeometry args={[1.6, 0.045, 0.1]} />
          <Mat color={C.wood} roughness={0.7} />
        </mesh>
      ))}
      {[0.62, 0.76].map((y) => (
        <mesh key={y} position={[0, y, -0.19 - (y - 0.62) * 0.16]} rotation={[-0.16, 0, 0]} castShadow>
          <boxGeometry args={[1.6, 0.1, 0.045]} />
          <Mat color={C.wood} roughness={0.7} />
        </mesh>
      ))}
    </group>
  );
}

function TrashBin() {
  return (
    <group>
      <mesh position={[0, 0.375, 0]} castShadow>
        <cylinderGeometry args={[0.22, 0.18, 0.75, 18]} />
        <Mat color={C.body} roughness={0.7} />
      </mesh>
      <mesh position={[0, 0.775, 0]} castShadow>
        <cylinderGeometry args={[0.24, 0.24, 0.05, 18]} />
        <Mat color={C.deep} />
      </mesh>
    </group>
  );
}

function ArrowMarker() {
  // 平贴地面的方向箭头（构图走位标记）。
  return (
    <group position={[0, 0.012, 0]}>
      <mesh rotation={[-Math.PI / 2, 0, 0]}>
        <planeGeometry args={[0.18, 0.7]} />
        <meshBasicMaterial color={C.arrow} transparent opacity={0.85} side={THREE.DoubleSide} />
      </mesh>
      <mesh name="arrow-tip" position={[0, 0, 0.47]} rotation={[-Math.PI / 2, 0, 0]}>
        <circleGeometry args={[0.24, 3, -Math.PI / 2]} />
        <meshBasicMaterial color={C.arrow} transparent opacity={0.85} side={THREE.DoubleSide} />
      </mesh>
    </group>
  );
}

/* ─── 渲染入口 ──────────────────────────────────────────────────────── */

function PropBody({ assetId }: { assetId: string }) {
  switch (assetId) {
    case 'chair': return <Chair />;
    case 'table-square': return <TableSquare />;
    case 'table-round': return <TableRound />;
    case 'sofa': return <Sofa />;
    case 'bed': return <Bed />;
    case 'floor-lamp': return <FloorLamp />;
    case 'door-frame': return <DoorFrame />;
    case 'window-wall': return <WindowWall />;
    case 'wall-2m': return <Wall width={2} />;
    case 'wall-3m': return <Wall width={3} />;
    case 'column': return <Column />;
    case 'stairs': return <Stairs />;
    case 'tree-small': return <TreeSmall />;
    case 'tree-big': return <TreeBig />;
    case 'rock': return <Rock />;
    case 'bush': return <Bush />;
    case 'car': return <Car />;
    case 'bicycle': return <Bicycle />;
    case 'streetlamp': return <StreetLamp />;
    case 'bench': return <Bench />;
    case 'trashbin': return <TrashBin />;
    case 'arrow': return <ArrowMarker />;
    default: return <Rock />;
  }
}

export const PropMesh = forwardRef<THREE.Group, {
  prop: PropTransform;
  selected: boolean;
  onSelect: (id: string, obj: THREE.Object3D) => void;
}>(function PropMesh({ prop, selected, onSelect }, ref) {
  const groupRef = useRef<THREE.Group>(null);
  useImperativeHandle(ref, () => groupRef.current!, []);
  const rotation: [number, number, number] = prop.rotation ?? [0, prop.rotationY, 0];
  const scale: [number, number, number] = prop.scaleXYZ ?? [prop.scale, prop.scale, prop.scale];
  return (
    <group
      ref={groupRef}
      name={`stage-prop-${prop.id}`}
      position={prop.position}
      rotation={rotation}
      scale={scale}
      onPointerDown={(e: ThreeEvent<PointerEvent>) => {
        e.stopPropagation();
        if (groupRef.current) onSelect(prop.id, groupRef.current);
      }}
    >
      <PropBody assetId={prop.assetId} />
      {/* 脚下指示圈 —— 与素体同款交互语言，用青灰区分道具。 */}
      <mesh name="stage-helper-ring" position={[0, 0.006, 0]} rotation={[-Math.PI / 2, 0, 0]} raycast={() => null}>
        <ringGeometry args={selected ? [0.24, 0.3, 32] : [0.24, 0.27, 32]} />
        <meshBasicMaterial
          color={selected ? '#9fb3c8' : '#64748b'}
          transparent
          depthWrite={false}
          opacity={selected ? 0.85 : 0.35}
          side={THREE.DoubleSide}
        />
      </mesh>
    </group>
  );
});
