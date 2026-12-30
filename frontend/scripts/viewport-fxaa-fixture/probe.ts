import {
  BufferAttribute,
  BufferGeometry,
  Mesh,
  MeshBasicMaterial,
  OrthographicCamera,
  Scene,
  WebGLRenderer,
} from "three";
import { pass } from "three/tsl";
import { RenderPipeline, WebGPURenderer } from "three/webgpu";
import { createWebGlFxaa } from "../../packages/render-pipeline/src/create-webgl-fxaa";
import { createWebGpuFxaa } from "../../packages/render-pipeline/src/create-webgpu-fxaa";

const gpu = location.search === "?webgpu";
const renderer = gpu
  ? new WebGPURenderer({ antialias: true, alpha: true })
  : new WebGLRenderer({
      antialias: false,
      alpha: true,
      preserveDrawingBuffer: true,
    });
if (renderer instanceof WebGPURenderer) {
  await renderer.init();
  if (
    !("isWebGPUBackend" in renderer.backend) ||
    !renderer.backend.isWebGPUBackend
  )
    throw new Error("Native WebGPU is required.");
}
renderer.setClearColor(0, 0);
document.body.append(renderer.domElement);
const scene = new Scene();
const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
camera.position.z = 2;
const geometry = new BufferGeometry();
geometry.setAttribute(
  "position",
  new BufferAttribute(
    new Float32Array([-0.83, -0.8, 0, 0.73, -0.8, 0, 0.61, 0.75, 0]),
    3,
  ),
);
const triangle = new Mesh(geometry, new MeshBasicMaterial({ color: 0xffffff }));
let sceneDraws = 0;
scene.onBeforeRender = () => sceneDraws++;
scene.add(triangle);

const webgl =
  renderer instanceof WebGLRenderer ? createWebGlFxaa(renderer) : undefined;
const source = pass(scene, camera);
const webgpu =
  renderer instanceof WebGPURenderer ? createWebGpuFxaa(source) : undefined;
const pipeline =
  renderer instanceof WebGPURenderer ? new RenderPipeline(renderer) : undefined;
const copy = document.createElement("canvas");
const context = copy.getContext("2d")!;

async function measure(
  enabled: boolean,
  dpr: number,
  width: number,
  dark: boolean,
) {
  triangle.material.color.setHex(dark ? 0 : 0xffffff);
  renderer.setPixelRatio(dpr);
  renderer.setSize(width, 132);
  if (pipeline && webgpu) {
    pipeline.outputColorTransform = !enabled;
    pipeline.outputNode = enabled ? webgpu.node : source;
    pipeline.needsUpdate = true;
  }
  const draw = (readPixels: boolean) => {
    if (renderer instanceof WebGLRenderer) {
      renderer.render(scene, camera);
      if (enabled) webgl?.apply();
    } else {
      if (enabled) webgpu?.resize(renderer);
      pipeline?.render();
    }
    if (readPixels) {
      context.clearRect(0, 0, copy.width, copy.height);
      context.drawImage(renderer.domElement, 0, 0);
    }
  };
  copy.width = renderer.domElement.width;
  copy.height = renderer.domElement.height;
  const tick = () => new Promise(requestAnimationFrame);
  for (let i = 0; i < 3; i++) {
    await tick();
    draw(true);
  }
  sceneDraws = 0;
  let totalMs = 0;
  for (let i = 0; i < 20; i++) {
    await tick();
    const start = performance.now();
    draw(true);
    totalMs += performance.now() - start;
  }
  const averageMs = totalMs / 20;
  const pixels = context.getImageData(0, 0, copy.width, copy.height).data;
  let edges = 0;
  let halos = 0;
  for (let index = 0; index < pixels.length; index += 4) {
    const alpha = pixels[index + 3];
    if (alpha > 2 && alpha < 253) {
      edges++;
      if (dark ? pixels[index] > 5 : pixels[index] < 220) halos++;
    }
  }
  const sample = (x: number, y: number) =>
    context.getImageData(
      Math.floor(copy.width * x),
      Math.floor(copy.height * y),
      1,
      1,
    ).data[3];
  return {
    edges,
    halos,
    averageMs,
    sceneDraws,
    interior: sample(0.6, 0.75),
    exterior: sample(0.1, 0.1),
    size: [copy.width, copy.height],
  };
}

function rebuildFxaaGraph() {
  if (!(renderer instanceof WebGPURenderer) || !pipeline) return [];
  const snapshots: number[] = [];
  for (let index = 0; index < 8; index++) {
    const replacement = createWebGpuFxaa(source);
    pipeline.outputColorTransform = false;
    pipeline.outputNode = replacement.node;
    pipeline.needsUpdate = true;
    replacement.resize(renderer);
    pipeline.render();

    pipeline.outputColorTransform = true;
    pipeline.outputNode = source;
    pipeline.needsUpdate = true;
    replacement.dispose();
    pipeline.render();
    snapshots.push(renderer.info.memory.textures);
  }
  return snapshots;
}

Object.assign(window, { measure, rebuildFxaaGraph });
