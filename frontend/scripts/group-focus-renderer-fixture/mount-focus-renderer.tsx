import {
  GroupFocusFog,
  GROUP_FOCUS_OUTSIDE_LAYER,
  RENDER_PIPELINE_PRE_SPLAT_TRANSPARENT_LAYER,
  RenderPipelineCanvas,
  useGroupFocusLayer,
  useOptionalRenderPipeline,
} from "@camera-path/render-pipeline";
import { raycastSceneAtPointer } from "@camera-path/scene-runtime/interaction/raycast-scene-at-pointer";
import {
  SceneSurface,
  SceneSurfaceProvider,
} from "@camera-path/scene-runtime/surface";
import { useGaussianRenderingBackend } from "@camera-path/scene-runtime/surface/ui/use-gaussian-rendering-backend";
import { configureWebGlViewport } from "@host/ui/scene-editor/ui/configure-webgl-viewport";
import { addAfterEffect, Canvas, useThree } from "@react-three/fiber";
import { useLayoutEffect, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { Mesh, NoToneMapping, PerspectiveCamera } from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { vec4 } from "three/tsl";

const width = 400;
const height = 300;
const tanHalfFov = Math.tan(Math.PI / 6);
const webgpu = new URLSearchParams(location.search).has("webgpu");
const camera = { position: [0, 0, 6] as const, fov: 60, near: 0.1, far: 30 };
const clear = [0, 0, 0, 0] as const;
const at = (
  [x, y]: readonly [number, number],
  d: number,
): [number, number, number] => [
  x * d * tanHalfFov * (width / height),
  y * d * tanHalfFov,
  6 - d,
];
const locations = {
  meshNear: [-0.74, 0.62],
  meshFar: [-0.37, 0.62],
  meshInside: [0, 0.62],
  premul: [0.37, 0.62],
  opaqueOutside: [0.74, 0.62],
  overlapFront: [-0.74, 0.24],
  overlapBack: [-0.37, 0.24],
  inFront: [0, 0.24],
  occluded: [0.37, 0.24],
  bareOpaque: [0.74, 0.24],
  splatNear: [-0.74, -0.29],
  splatFar: [-0.37, -0.29],
  splatInside: [0, -0.29],
  splatMix: [0.37, -0.29],
  splatOccluded: [0.74, -0.29],
  helper: [-0.37, -0.75],
  empty: [0.37, -0.75],
} as const;
const transmissionLocations = {
  throughGlass: [-0.66, 0.88],
  outsideDirect: [-0.28, 0.88],
} as const;
type Point = keyof typeof locations;
type MeshKind = "red" | "blue" | "opaque" | "premul";
const model = new GLTFLoader()
  .loadAsync("/focus-blend.glb")
  .then(({ scene }) => {
    const mesh = scene.getObjectByName("blend-source");
    if (
      !(mesh instanceof Mesh) ||
      Array.isArray(mesh.material) ||
      !mesh.material.transparent ||
      mesh.material.depthWrite
    ) {
      throw new Error("Expected a GLTF BLEND material with no depth writes");
    }
    const premul = mesh.material.clone();
    premul.premultipliedAlpha = true;
    return {
      red: mesh.material,
      blue: (scene.getObjectByName("blend-blue") as Mesh).material,
      opaque: (scene.getObjectByName("opaque-source") as Mesh).material,
      premul,
      geometry: mesh.geometry,
    };
  });
type Model = Awaited<typeof model>;

function Panel({
  data,
  point,
  id = point,
  kind,
  distance,
  outside = false,
}: {
  data: Model;
  point: Point;
  id?: string;
  kind: MeshKind;
  distance: number;
  outside?: boolean;
}) {
  const [mesh] = useState(() => {
    const mesh = new Mesh(data.geometry, data[kind]);
    mesh.name = id;
    return mesh;
  });
  useGroupFocusLayer(mesh, outside);
  return (
    <primitive
      object={mesh}
      position={at(locations[point], distance)}
      scale={distance * 0.12}
      dispose={null}
    />
  );
}

function Splat({
  point,
  id = point,
  distance,
  outside = false,
  blue = false,
}: {
  point: Point;
  id?: string;
  distance: number;
  outside?: boolean;
  blue?: boolean;
}) {
  const [source] = useState(() => ({
    kind: "url" as const,
    url: blue ? "/focus-blue.ply" : "/focus-red.ply",
    format: "ply" as const,
  }));
  return (
    <SceneSurface
      name={id}
      source={source}
      focusOutside={outside}
      scale={distance * 0.17}
      position={at(locations[point], distance)}
      onError={(error) => {
        throw error;
      }}
    />
  );
}

function Fixture() {
  const { camera: activeCamera, raycaster, scene, gl } = useThree();
  const pipeline = useOptionalRenderPipeline();
  const backend = useGaussianRenderingBackend(clear);
  const [data, setData] = useState<Model>();
  const [focus, setFocus] = useState(false);
  const [showEffect, setShowEffect] = useState(true);
  useLayoutEffect(() => {
    void model.then(setData);
  }, []);
  useLayoutEffect(() => {
    // Deliberately nonidentity: parity against this effect disabled proves it
    // is still downstream of focused and unfocused transparent color.
    if (!showEffect || !pipeline) return;
    return pipeline.registerEffect((output) =>
      vec4(output.rgb.mul(0.82), output.a),
    );
  }, [pipeline, showEffect]);
  useLayoutEffect(() => {
    if (!(activeCamera instanceof PerspectiveCamera))
      throw new Error("Expected perspective camera");
    const registerAfterRender = pipeline?.registerAfterRender ?? addAfterEffect;
    const canvas = gl.domElement;
    const snapshot = () => {
      const rect = canvas.getBoundingClientRect();
      const objects = ["meshNear", "meshInside", "splatNear", "splatInside"];
      return Object.fromEntries(
        objects.map((id) => {
          const object = scene.getObjectByName(id);
          const [x, y] = locations[id as Point];
          const picked = raycastSceneAtPointer(
            raycaster,
            { camera: activeCamera, scene },
            rect,
            {
              clientX: rect.left + ((1 + x) * rect.width) / 2,
              clientY: rect.top + ((1 - y) * rect.height) / 2,
            },
          ).some((hit) => hit.object === object);
          return [
            id,
            {
              uuid: object?.uuid,
              outside: object?.layers.isEnabled(GROUP_FOCUS_OUTSIDE_LAYER),
              material:
                object instanceof Mesh && !Array.isArray(object.material)
                  ? object.material.uuid
                  : null,
              visible: object?.visible,
              picked,
            },
          ];
        }),
      );
    };
    Object.assign(window, {
      focusProbe: {
        step: async (enabled: boolean, effect = true) => {
          flushSync(() => {
            setFocus(enabled);
            setShowEffect(effect);
          });
          for (let i = 0; i < 3; i++)
            await new Promise<void>((resolve) => {
              const release = registerAfterRender(() => {
                release();
                resolve();
              });
            });
          return snapshot();
        },
        snapshot,
        tileStatus: () =>
          (
            backend as unknown as {
              pass?: {
                getDebugInfo(): unknown;
              };
            }
          ).pass?.getDebugInfo(),
        points: Object.fromEntries(
          Object.entries({
            ...locations,
            ...(!webgpu && transmissionLocations),
          }).map(([id, [x, y]]) => [
            id,
            [
              Math.round(((1 + x) * width) / 2),
              Math.round(((1 - y) * height) / 2),
            ],
          ]),
        ),
      },
    });
    return () => {
      Reflect.deleteProperty(window, "focusProbe");
    };
  }, [activeCamera, backend, gl, pipeline, raycaster, scene]);
  return (
    <SceneSurfaceProvider backend={backend}>
      {focus && <GroupFocusFog />}
      {data && (
        <>
          <Panel
            data={data}
            point="meshNear"
            kind="red"
            distance={3}
            outside={focus}
          />
          <Panel
            data={data}
            point="meshFar"
            kind="red"
            distance={10}
            outside={focus}
          />
          <Panel data={data} point="meshInside" kind="red" distance={6} />
          <Panel
            data={data}
            point="premul"
            kind="premul"
            distance={6}
            outside={focus}
          />
          <Panel
            data={data}
            point="opaqueOutside"
            kind="opaque"
            distance={6}
            outside={focus}
          />
          <Panel
            data={data}
            point="overlapFront"
            kind="red"
            distance={4}
            outside={focus}
          />
          <Panel
            data={data}
            point="overlapFront"
            id="blue-back"
            kind="blue"
            distance={6}
          />
          <Panel
            data={data}
            point="overlapBack"
            kind="red"
            distance={6}
            outside={focus}
          />
          <Panel
            data={data}
            point="overlapBack"
            id="blue-front"
            kind="blue"
            distance={4}
          />
          <Panel
            data={data}
            point="inFront"
            kind="red"
            distance={4}
            outside={focus}
          />
          <Panel
            data={data}
            point="inFront"
            id="opaque-back"
            kind="opaque"
            distance={6}
          />
          <Panel
            data={data}
            point="occluded"
            kind="red"
            distance={6}
            outside={focus}
          />
          <Panel
            data={data}
            point="occluded"
            id="opaque-front"
            kind="opaque"
            distance={4}
          />
          <Panel data={data} point="bareOpaque" kind="opaque" distance={4} />
          <Panel
            data={data}
            point="splatOccluded"
            id="opaque-splat"
            kind="opaque"
            distance={4}
          />
        </>
      )}
      <Splat point="splatNear" distance={3} outside={focus} />
      <Splat point="splatFar" distance={10} outside={focus} />
      <Splat point="splatInside" distance={6} />
      <Splat point="splatMix" id="blue-splat" distance={5} blue />
      <Splat point="splatMix" distance={6} outside={focus} />
      <Splat point="splatOccluded" distance={6} outside={focus} />
      {!webgpu && <TransmissionPanels focus={focus} />}
      <mesh
        position={at(locations.helper, 5)}
        layers={RENDER_PIPELINE_PRE_SPLAT_TRANSPARENT_LAYER}
      >
        <planeGeometry args={[0.5, 0.2]} />
        <meshBasicMaterial color="#f6ac39" transparent opacity={0.65} />
      </mesh>
    </SceneSurfaceProvider>
  );
}

function TransmissionPanels({ focus }: { focus: boolean }) {
  const [outside, setOutside] = useState<Mesh | null>(null);
  useGroupFocusLayer(outside, focus);
  return (
    <>
      <mesh ref={setOutside} position={at([-0.47, 0.88], 6)}>
        <planeGeometry args={[3.25, 0.58]} />
        <meshBasicMaterial color="#da1608" />
      </mesh>
      <mesh position={at(transmissionLocations.throughGlass, 4)}>
        <planeGeometry args={[0.64, 0.34]} />
        <meshPhysicalMaterial
          color="#e0ffff"
          transmission={1}
          roughness={0}
          thickness={0}
          specularIntensity={0}
        />
      </mesh>
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  webgpu ? (
    <RenderPipelineCanvas
      camera={camera}
      sceneToneMapping={NoToneMapping}
      dpr={1}
    >
      <Fixture />
    </RenderPipelineCanvas>
  ) : (
    <Canvas camera={camera} flat dpr={1} onCreated={configureWebGlViewport}>
      <Fixture />
    </Canvas>
  ),
);
