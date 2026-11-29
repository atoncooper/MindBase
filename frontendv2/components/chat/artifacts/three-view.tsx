"use client";

// Declarative 3D math artifact renderer (three.js).
//
// The model never ships JavaScript: it sends a validated ThreeSpec (surfaces,
// parametric curves, polylines, point clouds, arrow vectors) and this component
// turns that data into a three.js scene. three.js is imported dynamically on
// the client only, so the chat shell keeps its bundle/SSR free of WebGL code.
// OrbitControls gives users drag-rotate / wheel-zoom; the canvas is disposed
// (geometries, materials, renderer, observers) when the artifact unmounts.
//
// No network access, no textures, no external assets (no CDN, no bind mounts).

import { useEffect, useRef, useState } from "react";
import type * as THREE_NS from "three";
import { isThreeSpec, type ThreeMeshSpec, type ThreeSpec } from "@/lib/artifacts/interactive-spec";
import { compileExprVars, type VarEvalFn } from "@/lib/artifacts/expr";

const DEFAULT_COLORS = ["#4F46E5", "#0EA5E9", "#F59E0B", "#10B981", "#EF4444", "#8B5CF6", "#EC4899", "#14B8A6"];
const TYPE_LABELS: Record<ThreeMeshSpec["type"], string> = {
  surface: "曲面",
  parametric: "参数曲线",
  curve: "三维折线",
  points: "点云",
  vectors: "向量场",
};

/** Math convention: z is up. three.js defaults to y-up, so every scene sets camera.up. */
const UP = [0, 0, 1] as const;

type ThreeModule = typeof import("three");
type LegendEntry = { label: string; color: string };

export function ThreeView({ spec, height = 340 }: { spec: ThreeSpec; height?: number }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [legend, setLegend] = useState<LegendEntry[]>([]);
  const [skipped, setSkipped] = useState(0);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || !isThreeSpec(spec)) return;

    let disposed = false;
    let cleanup: (() => void) | null = null;
    setError(null);
    setLegend([]);
    setSkipped(0);

    const setup = async () => {
      // Probe WebGL before loading three.js so unsupported devices get a plain
      // message instead of a thrown renderer constructor.
      let supported = false;
      try {
        const probe = document.createElement("canvas");
        supported = Boolean(probe.getContext("webgl2") ?? probe.getContext("webgl"));
      } catch {
        supported = false;
      }
      if (!supported) {
        if (!disposed) setError("当前浏览器 / 设备不支持 WebGL，暂时无法显示三维图形。");
        return;
      }

      let THREE: ThreeModule;
      let OrbitControls: typeof import("three/examples/jsm/controls/OrbitControls.js").OrbitControls;
      try {
        THREE = await import("three");
        ({ OrbitControls } = await import("three/examples/jsm/controls/OrbitControls.js"));
      } catch {
        if (!disposed) setError("三维渲染模块加载失败，请刷新页面后重试。");
        return;
      }
      if (disposed) return;

      const width = Math.max(host.clientWidth || 640, 240);
      const pixelHeight = Math.max(Math.round(height), 200);
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(50, width / pixelHeight, 0.001, 1e7);
      camera.up.set(UP[0], UP[1], UP[2]);

      let renderer: THREE_NS.WebGLRenderer;
      try {
        renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
      } catch {
        if (!disposed) setError("无法初始化 WebGL 渲染器（可能是显卡 / 浏览器限制）。");
        return;
      }
      renderer.setPixelRatio(Math.min(typeof window === "undefined" ? 1 : window.devicePixelRatio || 1, 2));
      renderer.setSize(width, pixelHeight, false);
      renderer.domElement.style.width = "100%";
      renderer.domElement.style.height = `${pixelHeight}px`;
      renderer.domElement.style.display = "block";
      renderer.domElement.setAttribute("aria-hidden", "true");
      host.appendChild(renderer.domElement);

      scene.add(new THREE.HemisphereLight(0xffffff, 0xd9d9e3, 1.15));
      const keyLight = new THREE.DirectionalLight(0xffffff, 1.35);
      keyLight.position.set(4, -6, 8);
      scene.add(keyLight);
      const fillLight = new THREE.DirectionalLight(0xffffff, 0.55);
      fillLight.position.set(-6, 4, -2);
      scene.add(fillLight);

      const box = new THREE.Box3();
      const entries: LegendEntry[] = [];
      let skipCount = 0;

      const colorFor = (mesh: ThreeMeshSpec, index: number) =>
        mesh.type === "vectors" ? mesh.vectors[0]?.color ?? DEFAULT_COLORS[index % DEFAULT_COLORS.length]! : mesh.color ?? DEFAULT_COLORS[index % DEFAULT_COLORS.length]!;

      const buildSurface = (mesh: Extract<ThreeMeshSpec, { type: "surface" }>, color: string) => {
        const fn: VarEvalFn = compileExprVars(mesh.expr, ["x", "y"]);
        const samples = Math.min(Math.max(Math.round(mesh.samples ?? 32), 2), 48);
        const positions: number[] = [];
        for (let i = 0; i <= samples; i += 1) {
          const x = mesh.xMin + ((mesh.xMax - mesh.xMin) * i) / samples;
          for (let j = 0; j <= samples; j += 1) {
            const y = mesh.yMin + ((mesh.yMax - mesh.yMin) * j) / samples;
            const z = fn({ x, y });
            positions.push(x, y, Number.isFinite(z) ? z : 0);
          }
        }
        const indices: number[] = [];
        for (let i = 0; i < samples; i += 1) {
          for (let j = 0; j < samples; j += 1) {
            const a = i * (samples + 1) + j;
            const b = a + 1;
            const c = a + (samples + 1);
            const d = c + 1;
            indices.push(a, b, c, b, d, c);
          }
        }
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
        geometry.setIndex(indices);
        geometry.computeVertexNormals();
        const material = new THREE.MeshStandardMaterial({
          color,
          side: THREE.DoubleSide,
          roughness: 0.6,
          metalness: 0.05,
        });
        const surface = new THREE.Mesh(geometry, material);
        scene.add(surface);
        box.expandByObject(surface);
      };

      const buildParametric = (
        mesh: Extract<ThreeMeshSpec, { type: "parametric" }>,
        color: string,
      ) => {
        const xFn = compileExprVars(mesh.x, ["t"]);
        const yFn = compileExprVars(mesh.y, ["t"]);
        const zFn = compileExprVars(mesh.z, ["t"]);
        const samples = Math.min(Math.max(Math.round(mesh.samples ?? 240), 2), 600);
        const points: THREE_NS.Vector3[] = [];
        for (let i = 0; i <= samples; i += 1) {
          const t = mesh.tMin + ((mesh.tMax - mesh.tMin) * i) / samples;
          const x = xFn({ t });
          const y = yFn({ t });
          const z = zFn({ t });
          if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) points.push(new THREE.Vector3(x, y, z));
        }
        if (points.length < 2) throw new Error("参数曲线采样点不足");
        const geometry = new THREE.BufferGeometry().setFromPoints(points);
        const line = new THREE.Line(geometry, new THREE.LineBasicMaterial({ color }));
        scene.add(line);
        box.expandByObject(line);
      };

      const buildCurve = (mesh: Extract<ThreeMeshSpec, { type: "curve" }>, color: string) => {
        const points = mesh.points.map((point) => new THREE.Vector3(point[0], point[1], point[2]));
        const geometry = new THREE.BufferGeometry().setFromPoints(points);
        const material = mesh.dashed
          ? new THREE.LineDashedMaterial({ color, dashSize: 0.12, gapSize: 0.08 })
          : new THREE.LineBasicMaterial({ color });
        const line = new THREE.Line(geometry, material);
        if (mesh.dashed) line.computeLineDistances();
        scene.add(line);
        box.expandByObject(line);
      };

      const buildPoints = (mesh: Extract<ThreeMeshSpec, { type: "points" }>, color: string) => {
        const positions: number[] = [];
        for (const point of mesh.points) positions.push(point[0], point[1], point[2]);
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
        const material = new THREE.PointsMaterial({
          color,
          size: mesh.size ?? 0.03,
          sizeAttenuation: true,
        });
        const cloud = new THREE.Points(geometry, material);
        scene.add(cloud);
        box.expandByObject(cloud);
      };

      const buildVectors = (mesh: Extract<ThreeMeshSpec, { type: "vectors" }>, fallbackColor: string) => {
        for (const vector of mesh.vectors) {
          const from = new THREE.Vector3(vector.from[0], vector.from[1], vector.from[2]);
          const to = new THREE.Vector3(vector.to[0], vector.to[1], vector.to[2]);
          const direction = to.clone().sub(from);
          const length = direction.length();
          if (!Number.isFinite(length) || length <= 1e-9) continue;
          const arrow = new THREE.ArrowHelper(
            direction.normalize(),
            from,
            length,
            vector.color ?? fallbackColor,
            length * 0.22,
            length * 0.12,
          );
          scene.add(arrow);
          box.expandByObject(arrow);
        }
      };

      for (const [index, mesh] of spec.meshes.entries()) {
        const color = colorFor(mesh, index);
        try {
          switch (mesh.type) {
            case "surface":
              buildSurface(mesh, color);
              break;
            case "parametric":
              buildParametric(mesh, color);
              break;
            case "curve":
              buildCurve(mesh, color);
              break;
            case "points":
              buildPoints(mesh, color);
              break;
            case "vectors":
              buildVectors(mesh, color);
              break;
          }
          entries.push({ label: mesh.type === "parametric" ? mesh.label ?? TYPE_LABELS[mesh.type] : TYPE_LABELS[mesh.type], color });
        } catch {
          // A bad expression should not blank the whole scene: skip that mesh and
          // tell the user how many were dropped (the server already validated,
          // this is belt-and-braces for legacy/edited payloads).
          skipCount += 1;
        }
      }

      if (box.isEmpty()) {
        box.setFromCenterAndSize(new THREE.Vector3(0, 0, 0), new THREE.Vector3(2, 2, 2));
      }
      const sphere = box.getBoundingSphere(new THREE.Sphere());
      const center = sphere.center;
      const radius = Math.max(sphere.radius, 0.5);

      if (spec.axes !== false) {
        const axesSize = radius * 1.25;
        scene.add(new THREE.AxesHelper(axesSize));
        // Axis labels are part of a "standard" math figure: AxesHelper alone
        // only shows RGB lines, not what x/y/z mean. Draw readable sprites at
        // each axis end (colors match AxesHelper: x red, y green, z blue).
        const addAxisLabel = (text: string, color: string, pos: [number, number, number]) => {
          const canvas = document.createElement("canvas");
          canvas.width = 512;
          canvas.height = 128;
          const ctx = canvas.getContext("2d");
          if (!ctx) return;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          let fontSize = 64;
          do {
            ctx.font = "600 " + fontSize + "px ui-sans-serif, system-ui, sans-serif";
            fontSize -= 4;
          } while (fontSize > 28 && ctx.measureText(text).width > 470);
          ctx.fillStyle = color;
          ctx.fillText(text, 256, 64);
          const texture = new THREE.CanvasTexture(canvas);
          texture.colorSpace = THREE.SRGBColorSpace;
          const material = new THREE.SpriteMaterial({
            map: texture,
            transparent: true,
            depthWrite: false,
            depthTest: false,
          });
          const sprite = new THREE.Sprite(material);
          sprite.position.set(pos[0], pos[1], pos[2]);
          sprite.scale.set(axesSize * 0.9, axesSize * 0.225, 1);
          sprite.renderOrder = 10;
          scene.add(sprite);
        };
        const labels = spec.axisLabels ?? {};
        const offset = axesSize * 1.08;
        addAxisLabel(labels.x?.trim() || "x", "#ef4444", [offset, 0, 0]);
        addAxisLabel(labels.y?.trim() || "y", "#22c55e", [0, offset, 0]);
        addAxisLabel(labels.z?.trim() || "z", "#3b82f6", [0, 0, offset]);
      }
      if (spec.grid !== false) {
        const gridSize = radius * 2.6;
        const grid = new THREE.GridHelper(gridSize, 10, 0xd4d4d8, 0xe4e4e7);
        // GridHelper lies in the XZ plane; rotate it into the math XY plane (z up).
        grid.rotation.x = Math.PI / 2;
        grid.position.set(center.x, center.y, box.min.z);
        scene.add(grid);
      }

      const target = spec.camera?.target
        ? new THREE.Vector3(spec.camera.target[0], spec.camera.target[1], spec.camera.target[2])
        : center.clone();
      if (spec.camera?.position) {
        camera.position.set(spec.camera.position[0], spec.camera.position[1], spec.camera.position[2]);
      } else {
        const direction = new THREE.Vector3(1, -1.15, 0.85).normalize();
        camera.position.copy(center.clone().add(direction.multiplyScalar(radius * 2.35)));
      }
      camera.near = Math.max(radius / 500, 0.001);
      camera.far = radius * 200 + 100;
      camera.updateProjectionMatrix();
      camera.lookAt(target);

      const controls = new OrbitControls(camera, renderer.domElement);
      controls.target.copy(target);
      controls.enableDamping = true;
      controls.dampingFactor = 0.08;
      controls.minDistance = radius * 0.05;
      controls.maxDistance = radius * 60;
      controls.update();

      let raf = 0;
      const renderLoop = () => {
        controls.update();
        renderer.render(scene, camera);
        raf = window.requestAnimationFrame(renderLoop);
      };
      raf = window.requestAnimationFrame(renderLoop);

      const resize = () => {
        const nextWidth = Math.max(host.clientWidth || width, 240);
        camera.aspect = nextWidth / pixelHeight;
        camera.updateProjectionMatrix();
        renderer.setSize(nextWidth, pixelHeight, false);
      };
      const observer = new ResizeObserver(resize);
      observer.observe(host);

      const disposeObject = (object: THREE_NS.Object3D) => {
        const mesh = object as THREE_NS.Mesh;
        if (mesh.geometry && typeof mesh.geometry.dispose === "function") mesh.geometry.dispose();
        const material = mesh.material as THREE_NS.Material | THREE_NS.Material[] | undefined;
        if (material) {
          for (const item of Array.isArray(material) ? material : [material]) item.dispose();
        }
      };

      cleanup = () => {
        window.cancelAnimationFrame(raf);
        observer.disconnect();
        controls.dispose();
        scene.traverse(disposeObject);
        renderer.dispose();
        if (renderer.domElement.parentNode === host) host.removeChild(renderer.domElement);
      };

      if (disposed) {
        cleanup();
        cleanup = null;
        return;
      }
      setLegend(entries);
      if (skipCount > 0) setSkipped(skipCount);
    };

    void setup();

    return () => {
      disposed = true;
      cleanup?.();
      cleanup = null;
    };
  }, [spec, height]);

  return (
    <div className="w-full">
      <div
        ref={hostRef}
        role="img"
        aria-label={`三维图形：${spec.title}。可用鼠标拖动旋转、滚轮缩放查看。`}
        style={{ height }}
        className="relative w-full overflow-hidden rounded-xl border border-border-subtle bg-[#fafafc]"
      >
        {error && (
          <div className="flex h-full items-center justify-center px-4 text-center text-[12px] leading-relaxed text-secondary">
            {error}
          </div>
        )}
      </div>
      {(legend.length > 0 || skipped > 0) && (
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-tertiary">
          {legend.map((entry, index) => (
            <span key={`${entry.label}-${index}`} className="inline-flex items-center gap-1">
              <span
                aria-hidden="true"
                className="inline-block h-2 w-2 rounded-sm"
                style={{ backgroundColor: entry.color }}
              />
              {entry.label}
            </span>
          ))}
          {skipped > 0 && <span>有 {skipped} 个图元因表达式无法解析已跳过</span>}
        </div>
      )}
      {(spec.caption || spec.axisLabels) && (
        <div className="mt-2 space-y-1 text-[11px] leading-relaxed text-tertiary">
          {spec.axisLabels && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              {spec.axisLabels.x && (
                <span className="inline-flex items-center gap-1">
                  <span aria-hidden="true" className="inline-block h-2 w-2 rounded-sm bg-[#ef4444]" />
                  x：{spec.axisLabels.x}
                </span>
              )}
              {spec.axisLabels.y && (
                <span className="inline-flex items-center gap-1">
                  <span aria-hidden="true" className="inline-block h-2 w-2 rounded-sm bg-[#22c55e]" />
                  y：{spec.axisLabels.y}
                </span>
              )}
              {spec.axisLabels.z && (
                <span className="inline-flex items-center gap-1">
                  <span aria-hidden="true" className="inline-block h-2 w-2 rounded-sm bg-[#3b82f6]" />
                  z：{spec.axisLabels.z}
                </span>
              )}
            </div>
          )}
          {spec.caption && <div className="text-secondary">{spec.caption}</div>}
        </div>
      )}
    </div>
  );
}
