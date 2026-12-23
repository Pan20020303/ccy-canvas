import { getModelTemplate } from '../../model-templates';
import type { AppProviderConfig } from '../../api/providerConfigs';
import { supportsModelVision } from '../../model-vision';
import { PROP_DEFS, propDefOf } from './director-props';

/**
 * AI 站位识别(director blocking recognition)的纯逻辑:
 *   - 提示词构造:把画面映射到导演台俯视坐标系(与 ReferenceLayerPlane 的
 *     平铺规则一致:长边 = 10 个单位,原点居中);
 *   - 结果解析:剥代码围栏 → JSON → clamp/校验成可直接放置的站位方案;
 *   - 视觉模型挑选:优先模板声明 supportsVision,再按名字启发。
 * 拆成独立文件以便单测(overlay 拖着 three/r3f,测试环境不友好)。
 */

export type BlockingActor = { label: string; x: number; z: number; rotationY: number };
export type BlockingProp = { assetId: string; x: number; z: number; rotationY: number; scale: number };
export type BlockingPlan = { actors: BlockingActor[]; props: BlockingProp[] };

/** 与 ReferenceLayerPlane 相同的平铺尺寸:长边 10,短边按图片宽高比。 */
export function stagePlaneSize(imgW: number, imgH: number): { w: number; h: number } {
  const long = 10;
  const ratio = imgW / imgH;
  const ar = imgW > 0 && imgH > 0 && Number.isFinite(ratio) && ratio > 0 ? ratio : 16 / 9;
  return ar >= 1 ? { w: long, h: long / ar } : { w: long * ar, h: long };
}

export function buildBlockingPrompt(imgW: number, imgH: number): string {
  const { w, h } = stagePlaneSize(imgW, imgH);
  const propList = PROP_DEFS.map((d) => `${d.id}(${d.zh})`).join('、');
  const range = (edge: number) => {
    const half = Number((edge / 2).toFixed(4));
    const limit = Number.isInteger(half) ? half.toFixed(1) : String(half);
    return `[-${limit}, ${limit}]`;
  };
  return [
    '你是舞台调度助手。把参考画面平铺在舞台地面，根据人物双脚和道具接地点摆放。画面中心是原点。',
    `画面向右是 +x，向下是 +z。落点范围为 x ∈ ${range(w)}，z ∈ ${range(h)}。使用舞台单位，长边为 10。`,
    'rotationY 为绕 Y 轴的弧度。朝画面下方为 0，朝右为 +1.5708，朝左为 -1.5708，朝上为 3.1416。车头也遵循此约定。',
    '最多 20 人。label 使用简短描述，x 和 z 取双脚中点。如果能明确判断人物面向某个目标，可提供 lookAt 的地面坐标，它优先于 rotationY。无法判断时省略 lookAt。',
    `最多 30 个道具。从以下清单选择 assetId，无法匹配时跳过。scale 为物体比例，正常为 1，范围 0.3 到 3。\n${propList}`,
    '只输出 JSON，所有坐标和角度使用有限数字。以下例子中人物面向右边的椅子。',
    '{"actors":[{"label":"人物甲","x":-1,"z":0,"rotationY":1.5708,"lookAt":{"x":1,"z":0}}],"props":[{"assetId":"chair","x":1,"z":0,"rotationY":-1.5708,"scale":1}]}',
    '没有识别到人物或物体时对应数组给 []。',
  ].join('\n');
}

type Point = { x: number; z: number };
type Entry = Record<string, unknown>;

function isEntry(value: unknown): value is Entry {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finite(value: unknown): number | null {
  if (typeof value === 'string' && /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) value = Number(value);
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function point(entry: unknown, w: number, h: number): Point | null {
  if (!isEntry(entry)) return null;
  const x = finite(entry.x), z = finite(entry.z);
  if (x == null || z == null) return null;
  return {
    x: Math.max(-w / 2, Math.min(w / 2, x)),
    z: Math.max(-h / 2, Math.min(h / 2, z)),
  };
}

// Three.js applies positive yaw from local +Z toward +X. A coincident
// target has no direction, so keep the explicitly supplied facing.
function facing(position: Point, entry: Entry, target: Point | null = null): number {
  if (target) {
    const dx = target.x - position.x, dz = target.z - position.z;
    if (Math.hypot(dx, dz) > 1e-6) return Math.atan2(dx, dz);
  }
  const radians = finite(entry.rotationY);
  if (radians != null && Math.abs(radians) <= 2 * Math.PI + 0.001) return radians;
  const degrees = finite(entry.rotationDegrees);
  return degrees != null && Math.abs(degrees) <= 360 ? degrees * Math.PI / 180 : 0;
}

/** 解析模型输出为站位方案。宽容:剥围栏、截取首个 {...} 块;失败返回 null。 */
export function parseBlockingPlan(raw: string, imgW?: number, imgH?: number): BlockingPlan | null {
  if (typeof raw !== 'string' || raw.length > 256 * 1024) return null;
  const { w, h } = imgW === undefined && imgH === undefined
    ? { w: 10, h: 10 } : stagePlaneSize(imgW ?? 0, imgH ?? 0);
  let text = raw.trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) text = fence[1].trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!isEntry(parsed)) return null;
  const actors: BlockingActor[] = [], props: BlockingProp[] = [];
  for (const entry of Array.isArray(parsed.actors) ? parsed.actors : []) {
    if (!isEntry(entry)) continue;
    const position = point(entry, w, h);
    if (!position) continue;
    const label = typeof entry.label === 'string' ? entry.label.replace(/\s+/g, ' ').trim() : '';
    actors.push({
      ...position,
      label: Array.from(label).slice(0, 20).join('') || `角色${actors.length + 1}`,
      rotationY: facing(position, entry, point(entry.lookAt, w, h)),
    });
    if (actors.length === 20) break;
  }
  for (const entry of Array.isArray(parsed.props) ? parsed.props : []) {
    if (!isEntry(entry) || typeof entry.assetId !== 'string') continue;
    const assetId = entry.assetId.trim();
    const prop = propDefOf(assetId);
    const position = point(entry, w, h);
    if (!position || prop.id !== assetId) continue;
    const yaw = facing(position, entry) - (prop.forwardYaw ?? 0);
    props.push({
      ...position, assetId, rotationY: yaw,
      scale: Math.max(0.3, Math.min(3, finite(entry.scale) ?? 1)),
    });
    if (props.length === 30) break;
  }
  if (actors.length === 0 && props.length === 0) return null;
  return { actors, props };
}

/** 从已配置的 provider 里挑一个能"看图"的文本模型。
 *  优先模板声明 supportsVision;其次名字启发(vl/vision/4o/gemini/glm-4v)。 */
export function pickVisionModel(configs: AppProviderConfig[]): string | null {
  const textModels: string[] = [];
  const seen = new Set<string>();
  for (const cfg of configs) {
    if (cfg.service_type !== 'text') continue;
    for (const candidate of [...(cfg.model_list ?? []), cfg.default_model]) {
      const m = typeof candidate === 'string' ? candidate.trim() : '';
      if (m && !seen.has(m) && supportsModelVision(m, cfg)) { seen.add(m); textModels.push(m); }
    }
  }
  return textModels.find((m) => getModelTemplate(m)?.supportsVision) ?? textModels[0] ?? null;
}
