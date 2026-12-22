// Loopback browser QA only; mounts the real segment and renderer paths.
import { configureWebGlViewport } from "@host/ui/scene-editor/ui/configure-webgl-viewport";
import {
  RenderPipelineCanvas,
  RENDER_PIPELINE_DECORATION_LAYER,
  useOptionalRenderPipeline,
} from "@camera-path/render-pipeline";
import { addAfterEffect, Canvas, useThree } from "@react-three/fiber";
import { useEffect, useLayoutEffect, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import {
  DoubleSide,
  Layers,
  Raycaster,
  Vector2,
  Vector3,
  type Intersection,
} from "three";
import { vec4 } from "three/tsl";
import { DistanceSegment } from "../packages/features/measurements/src/scene/distance-segment";

const params = new URLSearchParams(location.search);
const webgpu = params.get("renderer") === "webgpu";
const dpr = window.devicePixelRatio;
const cameraHeight = 0.4;
const camera = {
  position: [0, cameraHeight, 6] as const,
  fov: 60,
  near: 1,
  far: 20,
  zoom: Number(params.get("zoom")),
};
const sampleXs = [-0.38, -0.07, 0.07, 0.38];
const decorationLayers = new Layers();
decorationLayers.set(RENDER_PIPELINE_DECORATION_LAYER);

function FrameProbe({
  showDepth,
  sampleY,
  caseKey,
}: {
  showDepth: boolean;
  sampleY: number;
  caseKey: string;
}) {
  const { camera: activeCamera, gl, invalidate, raycaster, scene } = useThree();
  const pipeline = useOptionalRenderPipeline();
  const registerEffect = pipeline?.registerEffect;
  const registerAfterRender = pipeline?.registerAfterRender ?? addAfterEffect;
  useEffect(() => {
    if (!showDepth || !registerEffect) return;
    // Map shared sceneDepth to blue (clear), green (model at z=0), or
    // magenta (closer than z=1). This is the real input to post effects.
    const nearerThanWitness =
      ((5 - camera.near) * camera.far) / (5 * (camera.far - camera.near));
    return registerEffect((_color, depth) =>
      depth
        .lessThan(nearerThanWitness)
        .select(
          vec4(1, 0, 1, 1),
          depth.lessThan(0.999).select(vec4(0, 1, 0, 1), vec4(0, 0, 1, 1)),
        ),
    );
  }, [registerEffect, showDepth]);
  useLayoutEffect(() => {
    const target = Object.assign(window, {
      measurementCaseReady: caseKey,
      captureMeasurementFrame: () =>
        new Promise((resolve) => {
          const cleanup = registerAfterRender(() => {
            cleanup();
            const canvas = gl.domElement;
            const line = scene.getObjectByName("distance-measurement");
            const pick = new Raycaster();
            const samples = sampleXs.map((x) => {
              // Every line depth uses the same screen projection; measure both
              // plane interior and clear portions away from its silhouette edges.
              const p = new Vector3(x * 6, sampleY, 0).project(activeCamera);
              pick.setFromCamera(new Vector2(p.x, p.y), activeCamera);
              pick.layers.mask = raycaster.layers.mask;
              const hits = pick
                .intersectObjects(scene.children, true)
                .map(({ object }) => object.name);
              const lineExcluded = line ? !pick.layers.test(line.layers) : null;
              pick.layers.set(RENDER_PIPELINE_DECORATION_LAYER);
              const forcedLineHits = line
                ? pick.intersectObject(line).length
                : null;
              const realLineHits: Intersection[] = [];
              if (line) {
                // Bypass only the instance's no-op, not the geometry's native
                // hit test (which uses the actual rendered line resolution).
                pick.params.Line = { threshold: 0.01 };
                Object.getPrototypeOf(line).raycast.call(
                  line,
                  pick,
                  realLineHits,
                );
              }
              return {
                pixel: [
                  ((p.x + 1) * canvas.width) / 2,
                  ((1 - p.y) * canvas.height) / 2,
                ],
                hits,
                lineExcluded,
                forcedLineHits,
                realLineHits: realLineHits.length,
              };
            });
            resolve({ image: canvas.toDataURL(), samples });
          });
          invalidate();
        }),
    });
    return () => {
      Reflect.deleteProperty(target, "captureMeasurementFrame");
      Reflect.deleteProperty(target, "measurementCaseReady");
    };
  }, [
    activeCamera,
    gl,
    invalidate,
    raycaster,
    registerAfterRender,
    sampleY,
    scene,
    caseKey,
  ]);
  return null;
}

function Fixture() {
  const [state, setState] = useState<{
    lineZ: number | null;
    showDepth: boolean;
    showGrid: boolean;
  }>({
    lineZ: null,
    showDepth: false,
    showGrid: false,
  });
  useEffect(() => {
    const target = Object.assign(window, {
      setMeasurementCase: (
        lineZ: number | null,
        showDepth: boolean,
        showGrid: boolean,
      ) => flushSync(() => setState({ lineZ, showDepth, showGrid })),
    });
    return () => {
      Reflect.deleteProperty(target, "setMeasurementCase");
    };
  }, []);
  const { lineZ, showDepth, showGrid } = state;
  const span = 6 - (lineZ ?? 2);
  const lineY = showGrid ? 0 : cameraHeight + 0.075 * span;
  const sampleY = cameraHeight + ((lineY - cameraHeight) * 6) / span;
  const content = (
    <>
      <mesh name="opaque-plane" position={[0, cameraHeight, 0]}>
        <planeGeometry args={[2.4, 2]} />
        <meshBasicMaterial color="#777777" toneMapped={false} />
      </mesh>
      {/* Match the reference grid's translucent, depth-writing WebGPU plane. */}
      {showGrid && (
        <mesh
          layers={decorationLayers}
          rotation={[-Math.PI / 2, 0, 0]}
          renderOrder={webgpu ? -2 : -3}
        >
          <planeGeometry args={[40, 40]} />
          <meshBasicMaterial
            color="#777777"
            opacity={0.09}
            transparent
            depthWrite={webgpu}
            side={DoubleSide}
          />
        </mesh>
      )}
      {lineZ !== null && (
        <DistanceSegment
          start={[-0.55 * span, lineY, lineZ]}
          end={[0.55 * span, lineY, lineZ]}
          tint="#ff2020"
        />
      )}
      {showDepth && !webgpu && (
        // WebGL shares the default depth buffer. The witness draws after the
        // line and covers all samples unless the nearer line wrote depth.
        <mesh position={[0, 0, 1]} renderOrder={10} raycast={() => undefined}>
          <planeGeometry args={[15, 15]} />
          <meshBasicMaterial
            color="#00ff00"
            transparent
            depthWrite={false}
            toneMapped={false}
          />
        </mesh>
      )}
      <FrameProbe
        showDepth={showDepth}
        sampleY={sampleY}
        caseKey={JSON.stringify([lineZ, showDepth, showGrid])}
      />
    </>
  );
  return webgpu ? (
    <RenderPipelineCanvas camera={camera} dpr={dpr} frameloop="demand">
      {content}
    </RenderPipelineCanvas>
  ) : (
    <Canvas
      camera={camera}
      dpr={dpr}
      frameloop="demand"
      onCreated={configureWebGlViewport}
    >
      {content}
    </Canvas>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
