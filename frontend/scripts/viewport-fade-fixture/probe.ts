import {
  Mesh,
  MeshPhysicalMaterial,
  OrthographicCamera,
  PlaneGeometry,
  Scene,
  WebGLRenderer,
} from "three";
import { WebGPURenderer } from "three/webgpu";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { createTileViewportFadeMaterial } from "../../packages/scene-runtime/src/surface/adapters/3dgs-tile-webgpu/create-tile-viewport-fade-material";
import { createSparkViewportFadeMaterial } from "../../packages/scene-runtime/src/surface/adapters/spark/create-spark-viewport-fade-material";
import { ViewportMeshFade } from "../../packages/scene-runtime/src/viewport/viewport-mesh-fade";
import { viewportTimelinePlacements } from "../../packages/scene-runtime/src/viewport/viewport-timeline-placements";

const gpu = location.search === "?webgpu";
const renderer = gpu
  ? new WebGPURenderer({ antialias: false })
  : new WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
if (renderer instanceof WebGPURenderer) await renderer.init();
renderer.setSize(96, 96);
renderer.setClearColor(0);
document.body.append(renderer.domElement);
const scene = new Scene();
const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
camera.position.z = 3;
const fade = new ViewportMeshFade({
  fadeInOpaqueTransmissionPass: !gpu,
  createViewportFadeMaterial: (material) =>
    renderer instanceof WebGPURenderer
      ? createTileViewportFadeMaterial(renderer, material)
      : createSparkViewportFadeMaterial(material),
} as ConstructorParameters<typeof ViewportMeshFade>[0]);

// Two red texels, with alpha zero and 0.75.
const texture =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAD0lEQVR4nGP4z8DAAMQHAAy9Ar/wcQ9BAAAAAElFTkSuQmCC";

const positions = new Float32Array([
  -0.8, -0.8, 0, 0.8, -0.8, 0, 0.8, 0.8, 0, -0.8, 0.8, 0,
]);
const uv = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
const binary = new Uint8Array(
  positions.byteLength + uv.byteLength + indices.byteLength,
);
binary.set(new Uint8Array(positions.buffer));
binary.set(new Uint8Array(uv.buffer), positions.byteLength);
binary.set(
  new Uint8Array(indices.buffer),
  positions.byteLength + uv.byteLength,
);
const pixelCanvas = document.createElement("canvas");
pixelCanvas.width = pixelCanvas.height = 96;
const pixels = pixelCanvas.getContext("2d")!;

async function probe(alphaMode: "OPAQUE" | "MASK" | "BLEND", glass: boolean) {
  const gltf = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [
      {
        primitives: [
          {
            attributes: { POSITION: 0, TEXCOORD_0: 1 },
            indices: 2,
            material: 0,
          },
        ],
      },
    ],
    materials: [
      {
        alphaMode,
        alphaCutoff: 0.5,
        extensions: { KHR_materials_unlit: {} },
        pbrMetallicRoughness: { baseColorTexture: { index: 0 } },
      },
    ],
    extensionsUsed: ["KHR_materials_unlit"],
    textures: [{ sampler: 0, source: 0 }],
    images: [{ uri: texture }],
    samplers: [{ minFilter: 9728, magFilter: 9728 }],
    buffers: [{ byteLength: binary.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: positions.byteLength },
      {
        buffer: 0,
        byteOffset: positions.byteLength,
        byteLength: uv.byteLength,
      },
      {
        buffer: 0,
        byteOffset: positions.byteLength + uv.byteLength,
        byteLength: indices.byteLength,
      },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 4,
        type: "VEC3",
        min: [-0.8, -0.8, 0],
        max: [0.8, 0.8, 0],
      },
      { bufferView: 1, componentType: 5126, count: 4, type: "VEC2" },
      { bufferView: 2, componentType: 5123, count: 6, type: "SCALAR" },
    ],
  };
  const json = new TextEncoder().encode(JSON.stringify(gltf));
  const jsonSize = Math.ceil(json.length / 4) * 4;
  const bytes = new Uint8Array(28 + jsonSize + binary.length);
  const data = new DataView(bytes.buffer);
  [0x46546c67, 2, bytes.length, jsonSize, 0x4e4f534a].forEach((value, i) =>
    data.setUint32(i * 4, value, true),
  );
  bytes.fill(32, 20, 20 + jsonSize);
  bytes.set(json, 20);
  data.setUint32(20 + jsonSize, binary.length, true);
  data.setUint32(24 + jsonSize, 0x004e4942, true);
  bytes.set(binary, 28 + jsonSize);
  const { scene: asset } = await new GLTFLoader().parseAsync(bytes.buffer, "");
  viewportTimelinePlacements.set(asset, "mesh");
  scene.add(asset);
  const glassPane = new Mesh(
    new PlaneGeometry(1.8, 1.8),
    new MeshPhysicalMaterial({
      transmission: 1,
      thickness: 0,
      roughness: 0,
    }),
  );
  glassPane.position.z = 0.4;
  if (glass) scene.add(glassPane);
  scene.updateMatrixWorld(true);
  const result = [1, 0.5].map((factor) => {
    fade.draw(
      scene,
      camera,
      factor === 1 ? undefined : new Map([["mesh", factor]]),
      () => renderer.render(scene, camera),
    );
    pixels.drawImage(renderer.domElement, 0, 0);
    return [22, 74].map((x) => pixels.getImageData(x, 48, 1, 1).data[0]);
  });
  fade.dispose();
  scene.clear();
  glassPane.material.dispose();
  glassPane.geometry.dispose();
  return result;
}

Object.assign(window, { probe });

Object.assign(window, {
  measureAnnotations: async () =>
    (await import("./measurements")).measureAnnotations(gpu),
});
