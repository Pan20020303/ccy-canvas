import { describe, expect, it } from 'vitest';
import { Vector3 } from 'three';

import { buildBlockingPrompt, parseBlockingPlan, pickVisionModel, stagePlaneSize } from './director-blocking';
import type { AppProviderConfig } from '../../api/providerConfigs';

describe('stagePlaneSize', () => {
  it('坏尺寸回退到横屏尺寸，避免零宽平面与非有限比例', () => {
    for (const args of [[0, 0], [1, Infinity], [Infinity, 9], [NaN, 9], [Number.MAX_VALUE, Number.MIN_VALUE]]) {
      expect(stagePlaneSize(args[0], args[1])).toEqual(stagePlaneSize(16, 9));
    }
  });
  it('横图长边=10,短边按宽高比', () => {
    expect(stagePlaneSize(1600, 900)).toEqual({ w: 10, h: 10 / (1600 / 900) });
  });
  it('竖图高=10', () => {
    const { w, h } = stagePlaneSize(900, 1600);
    expect(h).toBe(10);
    expect(w).toBeCloseTo(10 * (900 / 1600));
  });
});

describe('parseBlockingPlan', () => {
  it('横竖图分别限制在参考层实际边界，保留数字字符串', () => {
    const raw = JSON.stringify({
      actors: [{ x: '-8', z: '4.75', label: '  甲\n  乙 ' }],
      props: [{ assetId: ' door-frame ', x: 9, z: -9, scale: '0.1' }],
    });
    const landscape = parseBlockingPlan(raw, 1920, 1080)!;
    const portrait = parseBlockingPlan(raw, 1080, 1920)!;
    expect(landscape.actors[0]).toMatchObject({ label: '甲 乙', x: -5, z: 2.8125 });
    expect(portrait.actors[0]).toMatchObject({ x: -2.8125, z: 4.75 });
    expect(landscape.props[0]).toMatchObject({ x: 5, z: -2.8125, scale: 0.3 });
    expect(portrait.props[0]).toMatchObject({ x: 2.8125, z: -5 });
    expect(buildBlockingPrompt(1600, 900)).toContain('z ∈ [-2.8125, 2.8125]');
  });

  it('拒绝缺坐标和非数值的记录，坏输入不能在原点生成假人或覆盖原场景', () => {
    const invalid = [null, [], {}, { x: ' ', z: 4 }, { x: false, z: 2 }, { x: null, z: 1 }, { x: '1e999', z: 1 }];
    expect(parseBlockingPlan(JSON.stringify({ actors: invalid, props: [{ assetId: 'chair', x: 0 }] }))).toBeNull();
    expect(parseBlockingPlan('{"actors":[{"x":1,"z":1e500}]}')).toBeNull();
    const plan = parseBlockingPlan(JSON.stringify({
      actors: [...invalid, ...Array(25).fill({ x: '0', z: 1, rotationY: 1000 })],
      props: Array(32).fill({ x: 1, z: 1, assetId: 'window-wall', scale: 'huge' }),
    }))!;
    expect(plan.actors).toHaveLength(20);
    expect(plan.actors[0]).toEqual({ label: '角色1', rotationY: 0, x: 0, z: 1 });
    expect(plan.props).toHaveLength(30);
    expect(plan.props[0].scale).toBe(1);
  });

  it('视线目标经 Three.js 绕 Y 轴后面向实际坐标，右侧是正 π/2', () => {
    for (const [x, z] of [[1, 0], [-1, 0], [0, -1], [0, 1], [1, 2]]) {
      const plan = parseBlockingPlan(JSON.stringify({ actors: [{ x: 0, z: 0, lookAt: { x, z } }] }))!;
      const facing = new Vector3(0, 0, 1).applyAxisAngle(new Vector3(0, 1, 0), plan.actors[0].rotationY);
      expect(facing.distanceTo(new Vector3(x, 0, z).normalize())).toBeLessThan(1e-6);
    }
    const plan = parseBlockingPlan('{"actors":[{"x":1,"z":0,"lookAt":{"x":1,"z":0},"rotationDegrees":90}]}')!;
    expect(plan.actors[0].rotationY).toBeCloseTo(Math.PI / 2);
    expect(buildBlockingPrompt(9, 16)).toContain('朝右为 +1.5708');
  });

  it('解析纯 JSON', () => {
    const plan = parseBlockingPlan('{"actors":[{"label":"男主","x":1,"z":2,"rotationY":0.5}],"props":[{"assetId":"chair","x":-1,"z":0,"rotationY":0,"scale":1.2}]}');
    expect(plan?.actors).toHaveLength(1);
    expect(plan?.actors[0]).toEqual({ label: '男主', x: 1, z: 2, rotationY: 0.5 });
    expect(plan?.props[0].assetId).toBe('chair');
    expect(plan?.props[0].scale).toBe(1.2);
  });

  it('剥代码围栏与前后废话', () => {
    const raw = '好的,分析如下:\n```json\n{"actors":[{"label":"A","x":0,"z":0,"rotationY":0}],"props":[]}\n```\n以上。';
    expect(parseBlockingPlan(raw)?.actors).toHaveLength(1);
  });

  it('过滤清单外道具、clamp 坐标与 scale', () => {
    const plan = parseBlockingPlan(JSON.stringify({
      actors: [{ label: 'B', x: 99, z: -99, rotationY: 0 }],
      props: [
        { assetId: 'ufo', x: 0, z: 0, rotationY: 0, scale: 1 },
        { assetId: 'rock', x: 0, z: 0, rotationY: 0, scale: 99 },
      ],
    }));
    expect(plan?.actors[0].x).toBe(5);
    expect(plan?.actors[0].z).toBe(-5);
    expect(plan?.props).toHaveLength(1);
    expect(plan?.props[0].scale).toBe(3);
  });

  it('空结果 / 非 JSON → null', () => {
    expect(parseBlockingPlan('{"actors":[],"props":[]}')).toBeNull();
    expect(parseBlockingPlan('识别不了')).toBeNull();
  });
});

describe('pickVisionModel', () => {
  const cfg = (models: string[], serviceType = 'text'): AppProviderConfig => ({
    id: 'x', name: 'x', vendor: 'x', service_type: serviceType, base_url: '', status: 'enabled',
    model_list: models, default_model: models[0] ?? '',
  } as unknown as AppProviderConfig);

  it('优先模板声明 supportsVision 的模型', () => {
    expect(pickVisionModel([cfg(['gpt-x', 'qwen3.7-plus'])])).toBe('qwen3.7-plus');
  });
  it('支持仅有默认模型的视觉配置', () => {
    expect(pickVisionModel([{ ...cfg([]), default_model: ' qwen-vl-max ' }])).toBe('qwen-vl-max');
  });
  it('名字启发:-vl / vision / 4o', () => {
    expect(pickVisionModel([cfg(['deepseek-chat', 'qwen-vl-max'])])).toBe('qwen-vl-max');
  });
  it('忽略非 text 通道;无候选 → null', () => {
    expect(pickVisionModel([cfg(['qwen3.7-plus'], 'image'), cfg(['deepseek-chat'])])).toBeNull();
  });
  it('识别 DeepSeek Flash 视觉模型，但不把 Pro 判为视觉模型', () => {
    expect(pickVisionModel([cfg(['deepseek-flash'])])).toBe('deepseek-flash');
    expect(pickVisionModel([cfg(['deepseek-v4-flash'])])).toBe('deepseek-v4-flash');
    expect(pickVisionModel([cfg(['deepseek-v4-flash-vision-exp'])])).toBe('deepseek-v4-flash-vision-exp');
    expect(pickVisionModel([cfg(['deepseek-v4-pro-vision-exp'])])).toBeNull();
  });
});

describe('buildBlockingPrompt', () => {
  it('包含坐标范围与道具清单', () => {
    const p = buildBlockingPrompt(1600, 900);
    expect(p).toContain('x ∈ [-5.0, 5.0]');
    expect(p).toContain('chair(椅子)');
    expect(p).toContain('"actors"');
  });
});
