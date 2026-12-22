// Loopback browser QA only; mounts the real segment and renderer paths.
import { configureWebGlViewport } from "@host/ui/scene-editor/ui/configure-webgl-viewport";
import {
  RenderPipelineCanvas,
  RENDER_PIPELINE_DECORATION_LAYER,
  useOptionalRenderPipeline,
} from "@camera-path/render-pipeline";
import { addAfterEffect, Canvas, useThree } from "@react-three/fiber";
import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import {
  LineSegments,
  Raycaster,
  Vector2,
  Vector3,
  type Intersection,
} from "three";
import { vec4 } from "three/tsl";
import { DistanceSegment } from "../packages/features/measurements/src/scene/distance-segment";

const webgpu = location.search === "?webgpu";
const camera = { position: [0, 0, 6] as const, fov: 60, near: 1, far: 20 };
const sampleXs = [-0.38, -0.07, 0.07, 0.38];

function FrameProbe({ showDepth }: { showDepth: boolean }) {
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
  useEffect(() => {
    const target = Object.assign(window, {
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
              const p = new Vector3(x * 6, 0.45, 0).project(activeCamera);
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
              if (line instanceof LineSegments) {
                pick.params.Line = { threshold: 0.01 };
                LineSegments.prototype.raycast.call(line, pick, realLineHits);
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
    };
  }, [activeCamera, gl, invalidate, raycaster, registerAfterRender, scene]);
  return null;
}

function Fixture() {
  const [state, setState] = useState<{
    lineZ: number | null;
    showDepth: boolean;
  }>({
    lineZ: null,
    showDepth: false,
  });
  useEffect(() => {
    const target = Object.assign(window, {
      setMeasurementCase: (lineZ: number | null, showDepth: boolean) =>
        flushSync(() => setState({ lineZ, showDepth })),
    });
    return () => {
      Reflect.deleteProperty(target, "setMeasurementCase");
    };
  }, []);
  const { lineZ, showDepth } = state;
  const span = lineZ === null ? 0 : 6 - lineZ;
  const content = (
    <>
      <mesh name="opaque-plane">
        <planeGeometry args={[2.4, 2]} />
        <meshBasicMaterial color="#777777" toneMapped={false} />
      </mesh>
      {lineZ !== null && (
        <DistanceSegment
          start={[-0.55 * span, 0.075 * span, lineZ]}
          end={[0.55 * span, 0.075 * span, lineZ]}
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
      <FrameProbe showDepth={showDepth} />
    </>
  );
  return webgpu ? (
    <RenderPipelineCanvas camera={camera} dpr={1} frameloop="demand">
      {content}
    </RenderPipelineCanvas>
  ) : (
    <Canvas
      camera={camera}
      dpr={1}
      frameloop="demand"
      onCreated={configureWebGlViewport}
    >
      {content}
    </Canvas>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
