import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import * as THREE from 'three';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { useStore } from '../../store';
import { canvasToDataUrl, clampNumber, loadImageElement, uploadImageSource } from './image-source';

// PanoramaSphere renders the equirectangular panorama on the inside of a
// sphere (BackSide), with the camera at the origin. This is the standard
// way to view a 2:1 360 panorama as a true sphere — instead of a flat
// horizontally-scrolling strip, the viewer sees the world projected onto
// the inside of the sphere and can look around in 360°.
function PanoramaSphere({ texture, aspect }: { texture: THREE.Texture; aspect: number }) {
  const gl = useThree((state) => state.gl);
  // 各向异性过滤:球面掠射角(地板/天花板/侧向扫视)下没有它,mipmap 会把纹理
  // 糊成一片 —— 这是"预览不清楚"的主因之一。
  useEffect(() => {
    texture.anisotropy = gl.capabilities.getMaxAnisotropy();
    texture.needsUpdate = true;
  }, [gl, texture]);
  // 等距柱状投影里水平 360° 铺满图宽,竖向角度跨度 = 2π·h/w:只有严格 2:1 的图
  // 才覆盖满 ±90°。之前无脑铺满整球,16:9/21:9 的产出被竖向硬拉到两极,看起来
  // "整个世界是个圆的"。这里按图片宽高比只贴对应的纬度带(不足 2:1 的图退化为
  // 整球,因为信息本来就不够)。
  const thetaLength = Math.min(Math.PI, (2 * Math.PI) / Math.max(aspect, 0.01));
  const thetaStart = (Math.PI - thetaLength) / 2;
  return (
    // scale(-1,1,1) + BackSide 是配套的:three.js 对负行列式矩阵会自动翻转
    // frontFace,两者叠加 = 从球内看、纹理不镜像。单用任意一个都不对
    // (只 BackSide 会左右镜像;只 scale -1 会整面被剔除 → 全黑)。
    <mesh scale={[-1, 1, 1]}>
      <sphereGeometry args={[50, 96, 64, 0, Math.PI * 2, thetaStart, thetaLength]} />
      <meshBasicMaterial map={texture} side={THREE.BackSide} toneMapped={false} />
    </mesh>
  );
}

// PanoramaCameraRig drives the camera rotation from yaw/pitch state. The
// camera stays at origin (we never translate it — only rotate). Yaw rotates
// around world-Y, pitch tilts up/down.
function PanoramaCameraRig({ yaw, pitch, fov }: { yaw: number; pitch: number; fov: number }) {
  const { camera } = useThree();
  useEffect(() => {
    if (camera instanceof THREE.PerspectiveCamera) {
      camera.fov = fov;
      camera.updateProjectionMatrix();
    }
  }, [camera, fov]);
  useFrame(() => {
    camera.rotation.order = 'YXZ';
    camera.rotation.y = yaw;
    camera.rotation.x = pitch;
    camera.rotation.z = 0;
  });
  return null;
}

export default function PanoramaPreviewModal({
  src,
  nodeId,
  onClose,
}: {
  src: string;
  nodeId: string;
  onClose: () => void;
}) {
  const language = useStore((state) => state.language);
  const nodes = useStore((state) => state.nodes);
  const addNode = useStore((state) => state.addNode);
  const onConnect = useStore((state) => state.onConnect);
  // yaw / pitch in radians, mapped to camera rotation. yaw wraps over 2π,
  // pitch clamped to ±~75° so the viewer can't flip past the poles.
  const [yaw, setYaw] = useState(0);
  const [pitch, setPitch] = useState(0);
  const [fov, setFov] = useState(75);
  const [capturing, setCapturing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [texture, setTexture] = useState<THREE.Texture | null>(null);
  // 源图宽高比(w/h):决定球面上贴图的纬度带跨度(严格 2:1 才覆盖满 ±90°)。
  const [aspect, setAspect] = useState(2);
  const dragRef = useRef<{ x: number; y: number; yaw: number; pitch: number; width: number; height: number } | null>(null);
  const glRef = useRef<THREE.WebGLRenderer | null>(null);
  const sourceNode = nodes.find((node) => node.id === nodeId);

  // Load the panorama as a Three.js texture. We go through loadImageElement
  // (which fetches via the proxy-media endpoint into a blob: URL) — blob
  // URLs are CORS-free, which sidesteps the "tainted canvas" / CORS failure
  // that bare TextureLoader hits on cross-origin equirectangular images.
  useEffect(() => {
    let cancelled = false;
    let createdTexture: THREE.Texture | null = null;
    (async () => {
      try {
        const img = await loadImageElement(src);
        if (cancelled) return;
        const tex = new THREE.Texture(img);
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.magFilter = THREE.LinearFilter;
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.generateMipmaps = true;
        tex.needsUpdate = true;
        createdTexture = tex;
        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
          setAspect(img.naturalWidth / img.naturalHeight);
        }
        setTexture(tex);
      } catch (err) {
        if (cancelled) return;
        // Surface a useful message: loadImageElement may throw a real Error
        // (proxy non-2xx), but DOM image errors come through as plain
        // exceptions with name "Error" too.
        const msg = err instanceof Error && err.message ? err.message : 'Failed to load panorama';
        setError(msg);
      }
    })();
    return () => {
      cancelled = true;
      if (createdTexture) createdTexture.dispose();
    };
  }, [src]);

  // Capture the current view by reading the WebGL canvas directly. We force
  // a render before reading so the buffer matches what the user sees, then
  // resize-blit it to a 1280x720 output canvas (consistent with what the
  // backend treats as a "reference image"). The renderer is created with
  // preserveDrawingBuffer:true so toDataURL doesn't return a blank image.
  const captureCurrentView = useCallback(async () => {
    if (capturing) return;
    const gl = glRef.current;
    if (!gl) {
      setError('Renderer not ready');
      return;
    }
    setCapturing(true);
    setError(null);
    try {
      // Force a render pass so the framebuffer reflects the current pose.
      const scene = (gl as unknown as { scene?: THREE.Scene }).scene;
      const camera = (gl as unknown as { camera?: THREE.Camera }).camera;
      if (scene && camera) {
        gl.render(scene, camera);
      }
      const srcCanvas = gl.domElement;
      const outW = 1280;
      const outH = 720;
      const outCanvas = document.createElement('canvas');
      outCanvas.width = outW;
      outCanvas.height = outH;
      const ctx = outCanvas.getContext('2d');
      if (!ctx) throw new Error('Canvas unavailable');
      ctx.fillStyle = '#050505';
      ctx.fillRect(0, 0, outW, outH);
      ctx.drawImage(srcCanvas, 0, 0, srcCanvas.width, srcCanvas.height, 0, 0, outW, outH);

      const dataUrl = await canvasToDataUrl(outCanvas);
      let stableUrl = dataUrl;
      try {
        stableUrl = await uploadImageSource(dataUrl, `panorama-view-${Date.now()}.png`);
      } catch {
        // DataURL still works locally if upload is temporarily unavailable.
      }
      const base = sourceNode?.position ?? { x: 0, y: 0 };
      const captureId = `pano-view-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      addNode({
        id: captureId,
        type: 'referenceImageNode',
        position: { x: base.x + 360, y: base.y + 90 },
        data: {
          url: stableUrl,
          sourceName: language === 'zh' ? '全景视角截图.png' : 'panorama-view.png',
          sourceKind: 'derived',
          sourceNodeId: nodeId,
          derivedFromNodeId: nodeId,
          derivationAction: 'panorama_capture',
          mediaWidth: outW,
          mediaHeight: outH,
        },
      } as never);
      onConnect({ source: nodeId, target: captureId, sourceHandle: null, targetHandle: null } as never);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCapturing(false);
    }
  }, [addNode, capturing, language, nodeId, onConnect, sourceNode?.position]);

  // Drag converts pixel deltas into camera rotation: full panel width
  // covers 360° yaw, full panel height covers ~135° pitch.
  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    dragRef.current = { x: event.clientX, y: event.clientY, yaw, pitch, width: rect.width, height: rect.height };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = dragRef.current;
    if (!start) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    const yawSpan = Math.PI * 2;
    const pitchSpan = Math.PI * 0.75;
    const pitchLimit = Math.PI * 0.42;
    const nextYaw = start.yaw - (dx / Math.max(1, start.width)) * yawSpan;
    const nextPitch = clampNumber(start.pitch + (dy / Math.max(1, start.height)) * pitchSpan, -pitchLimit, pitchLimit);
    setYaw(nextYaw);
    setPitch(nextPitch);
  };
  const handlePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    dragRef.current = null;
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // Pointer may already be released by the browser.
    }
  };

  // Wheel zooms by changing FOV (smaller fov = closer view).
  const handleWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    event.stopPropagation();
    setFov((prev) => clampNumber(prev + (event.deltaY > 0 ? 4 : -4), 30, 100));
  };

  // Yaw normalized to 0–360 for the readout.
  const yawDeg = (((yaw * 180 / Math.PI) % 360) + 360) % 360;
  const pitchDeg = -pitch * 180 / Math.PI;

  return createPortal(
    <div className="fixed inset-0 z-[240] flex items-center justify-center bg-black/86 p-6 backdrop-blur-xl" onMouseDown={onClose}>
      <div
        className="flex max-h-[92vh] w-full max-w-6xl flex-col overflow-hidden rounded-3xl border border-white/12 bg-[#0d1015] shadow-[0_30px_120px_rgba(0,0,0,0.62)]"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-white/10 px-5 py-4">
          <div>
            <div className="text-sm font-semibold text-white">{language === 'zh' ? '720° 全景预览' : '720° panorama preview'}</div>
            <div className="mt-1 text-xs text-neutral-400">
              {language === 'zh' ? '拖动旋转视角，滚轮缩放，截出当前角度会生成新的参考图节点。' : 'Drag to rotate, wheel to zoom. Capture creates a new reference image node.'}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={captureCurrentView}
              disabled={capturing || !texture}
              className="rounded-xl border border-cyan-300/25 bg-cyan-400/12 px-3 py-2 text-xs font-semibold text-cyan-100 transition hover:bg-cyan-400/20 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {capturing ? (language === 'zh' ? '截图中...' : 'Capturing...') : (language === 'zh' ? '截出当前角度' : 'Capture angle')}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-xs text-neutral-200 transition hover:bg-white/10"
            >
              {language === 'zh' ? '关闭' : 'Close'}
            </button>
          </div>
        </div>
        <div className="p-5">
          <div
            className="relative h-[68vh] min-h-[360px] overflow-hidden rounded-2xl border border-white/10 bg-black shadow-inner cursor-grab active:cursor-grabbing select-none"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            onWheel={handleWheel}
          >
            {texture ? (
              <Canvas
                gl={{ preserveDrawingBuffer: true, antialias: true }}
                // 高分屏按 devicePixelRatio 渲染(上限 2),否则按 CSS 像素出图必然发虚。
                dpr={[1, 2]}
                camera={{ fov, near: 0.1, far: 1100, position: [0, 0, 0] }}
                onCreated={(state) => {
                  glRef.current = state.gl;
                  // Stash scene/camera on the renderer so captureCurrentView
                  // can force a render before reading the framebuffer.
                  (state.gl as unknown as { scene?: THREE.Scene; camera?: THREE.Camera }).scene = state.scene;
                  (state.gl as unknown as { scene?: THREE.Scene; camera?: THREE.Camera }).camera = state.camera;
                }}
                className="absolute inset-0"
              >
                <PanoramaSphere texture={texture} aspect={aspect} />
                <PanoramaCameraRig yaw={yaw} pitch={pitch} fov={fov} />
              </Canvas>
            ) : (
              <div className="flex h-full w-full items-center justify-center text-xs text-neutral-500">
                {language === 'zh' ? '加载中...' : 'Loading...'}
              </div>
            )}
            <div className="pointer-events-none absolute inset-x-0 top-0 h-24 bg-gradient-to-b from-black/45 to-transparent" />
            <div className="pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-cyan-200/35" />
            <div className="pointer-events-none absolute left-4 top-4 rounded-full border border-white/12 bg-black/45 px-3 py-1 text-xs text-white/80 backdrop-blur tabular-nums">
              yaw {Math.round(yawDeg)}° · pitch {Math.round(pitchDeg)}° · fov {Math.round(fov)}°
            </div>
          </div>
          {error ? (
            <div className="mt-3 rounded-xl border border-rose-400/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-100">
              {language === 'zh' ? `预览失败：${error}` : `Preview failed: ${error}`}
            </div>
          ) : null}
        </div>
      </div>
    </div>,
    document.body,
  );
}
