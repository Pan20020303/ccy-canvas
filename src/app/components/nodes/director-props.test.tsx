/* @vitest-environment jsdom */
import { act, createRef } from 'react';
import { createRoot, extend } from '@react-three/fiber';
import * as THREE from 'three';
import { SVGRenderer } from 'three/examples/jsm/renderers/SVGRenderer.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parseBlockingPlan } from './director-blocking';
import { PROP_DEFS, PropMesh } from './director-props';

// Node defaults to Fiber's legacy CJS entry. Load its module build just
// like Vite does, so the reconciler and SVG renderer use the same Three.
vi.mock('@react-three/fiber', async () => {
  const entry = '@react-three/fiber/dist/react-three-fiber.esm.js';
  return import(entry);
});

// Use Fiber's actual reconciler and Three's CPU renderer in CI. A nonempty
// SVG requires real projected triangles, not just a tree of JSX components.
describe('导演台道具', () => {
  const root = createRoot(document.createElement('canvas'));
  const renderer = new SVGRenderer();
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 100);
  const objects = new Map<string, THREE.Group>();

  beforeAll(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    extend({
      Group: THREE.Group, Mesh: THREE.Mesh, AmbientLight: THREE.AmbientLight,
      BoxGeometry: THREE.BoxGeometry, SphereGeometry: THREE.SphereGeometry,
      RingGeometry: THREE.RingGeometry, CylinderGeometry: THREE.CylinderGeometry,
      ConeGeometry: THREE.ConeGeometry, DodecahedronGeometry: THREE.DodecahedronGeometry,
      TorusGeometry: THREE.TorusGeometry, PlaneGeometry: THREE.PlaneGeometry,
      CircleGeometry: THREE.CircleGeometry,
      MeshStandardMaterial: THREE.MeshStandardMaterial, MeshBasicMaterial: THREE.MeshBasicMaterial,
    });
    await root.configure({ gl: renderer, scene, frameloop: 'never', size: { width: 360, height: 360, top: 0, left: 0 } });
    const refs = PROP_DEFS.map(() => createRef<THREE.Group>());
    await act(async () => {
      root.render(<>
        <ambientLight intensity={1} />
        {PROP_DEFS.map(({ id }, index) => <PropMesh key={id} ref={refs[index]} selected={false} onSelect={() => {}} prop={{
          id, assetId: id, label: id, position: [0, 0, 0], rotationY: 0, scale: 1,
        }} />)}
      </>);
    });
    PROP_DEFS.forEach(({ id }, index) => {
      const group = refs[index].current!;
      expect(group.name).toBe(`stage-prop-${id}`);
      const ring = group.getObjectByName('stage-helper-ring');
      expect(ring).toBeInstanceOf(THREE.Mesh);
      ring!.visible = false;
      group.visible = false;
      objects.set(id, group);
    });
    expect(objects.size).toBe(PROP_DEFS.length);
  });
  afterAll(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });

  it.each(PROP_DEFS)('$zh 能单独出图，体积有限并落在地面', ({ id }) => {
    const group = objects.get(id)!;
    group.visible = true;
    try {
      group.updateMatrixWorld(true);
      const bounds = new THREE.Box3();
      group.traverseVisible(obj => {
        if (obj instanceof THREE.Mesh) bounds.expandByObject(obj, true);
      });
      const size = bounds.getSize(new THREE.Vector3());
      expect(bounds.min.y).toBeCloseTo(id === 'arrow' ? 0.012 : 0, 4);
      expect(size.x).toBeGreaterThan(0.05);
      expect(size.z).toBeGreaterThan(0.05);
      if (id !== 'arrow') expect(size.y).toBeGreaterThan(0.1);
      expect(size.length()).toBeLessThan(6);
      const center = bounds.getCenter(new THREE.Vector3());
      camera.position.copy(center).addScaledVector(new THREE.Vector3(1, 0.9, 1.3).normalize(), size.length() * 1.45);
      camera.lookAt(center);
      renderer.render(scene, camera);
      expect(renderer.info.render.faces).toBeGreaterThan(0);
      expect(renderer.domElement.querySelector('path')).not.toBeNull();
      expect(renderer.domElement.outerHTML).not.toMatch(/NaN|Infinity/);
    } finally {
      group.visible = false;
    }
  });

  it('门洞和窗洞支持取景，窗沿和门柱能挡住视线', () => {
    function intersects(id: string, x: number, y: number) {
      const ray = new THREE.Raycaster(new THREE.Vector3(x, y, 2), new THREE.Vector3(0, 0, -1));
      return ray.intersectObject(objects.get(id)!, true).length > 0;
    }
    expect(intersects('door-frame', 0, 1.6)).toBe(false);
    expect(intersects('door-frame', 0.5, 1.6)).toBe(true);
    expect(intersects('window-wall', 0.35, 1.6)).toBe(false);
    expect(intersects('window-wall', 0.35, 0.89)).toBe(true);
  });

  it('箭头与旧车身朝向都能映射到向右的走位', () => {
    for (const [assetId, marker] of [['arrow', 'arrow-tip'], ['car', 'headlamp']]) {
      const plan = parseBlockingPlan(JSON.stringify({ props: [{assetId, x:0, z:0, rotationY:Math.PI/2}] }))!;
      const group = objects.get(assetId)!;
      group.rotation.y = plan.props[0].rotationY;
      const front = group.getObjectByName(marker)!.getWorldPosition(new THREE.Vector3());
      expect(front.x).toBeGreaterThan(Math.abs(front.z));
      group.rotation.y = 0;
    }
  });
});
