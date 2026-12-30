import { createRoot, extend } from "@react-three/fiber";
import { Group, OrthographicCamera, Scene, WebGLRenderer } from "three";
import { WebGPURenderer } from "three/webgpu";
import { ViewportTimelineFrame } from "../../packages/scene-runtime/src/viewport/viewport-timeline-frame";
import { TimelineVisibilityGroup } from "../../packages/scene-runtime/src/viewport/timeline-visibility-group";
import { DistanceSegment } from "../../packages/features/measurements/src/scene/distance-segment";
import { AreaSurface } from "../../packages/features/measurements/src/scene/area-surface";
import { MeasurementLabel } from "../../packages/features/measurements/src/scene/measurement-label";
import { SceneTextLabel } from "../../packages/features/measurements/src/scene/scene-text-label";

extend({ Group });

const size = 120;
const distance = { kind: "distance_measurement", id: "length" } as const;
const area = { kind: "area_measurement", id: "area" } as const;
const text = { kind: "text_label", id: "room" } as const;
const keys = [
  "distance_measurement:length",
  "area_measurement:area",
  "text_label:room",
];
const source = {
  objects: keys.map((id) => ({ id, parent_id: null, visible: true })),
  revision: 1,
  tracks: [],
  durationSeconds: 6,
  annotationFades: [distance, area, text].flatMap((target) => [
    { kind: "fade_in" as const, target, start_seconds: 0, duration_seconds: 2 },
    {
      kind: "fade_out" as const,
      target,
      start_seconds: 4,
      duration_seconds: 2,
    },
  ]),
};

export async function measureAnnotations(gpu: boolean) {
  const canvas = document.createElement("canvas");
  const host = document.createElement("div");
  host.style.position = "relative";
  host.append(canvas);
  document.body.append(host);
  const renderer = gpu
    ? new WebGPURenderer({ canvas, antialias: false })
    : new WebGLRenderer({
        canvas,
        antialias: false,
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
  renderer.setClearColor(0);
  const scene = new Scene();
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  Object.assign(camera, { manual: true });
  camera.position.z = 3;
  camera.layers.enableAll();
  const root = createRoot(canvas);
  await root.configure({
    gl: renderer as unknown as WebGLRenderer,
    scene,
    camera,
    dpr: 1,
    frameloop: "never",
    size: { width: size, height: size, left: 0, top: 0 },
  });
  root.render(
    <>
      <TimelineVisibilityGroup id={keys[0]}>
        <DistanceSegment
          timelineTargetId={keys[0]}
          start={[-0.85, 0, 0]}
          end={[-0.2, 0, 0]}
          tint="#ff0000"
        />
        <MeasurementLabel
          anchor={[-0.5, 0, 0]}
          value={0.65}
          unit="m"
          tint="#ff0000"
        />
      </TimelineVisibilityGroup>
      <TimelineVisibilityGroup id={keys[1]}>
        <AreaSurface
          timelineTargetId={keys[1]}
          vertices={[
            [0.2, -0.5, 0],
            [0.85, -0.5, 0],
            [0.5, 0.5, 0],
          ]}
          triangles={[[0, 1, 2]]}
          tint="#00ff00"
        />
        <MeasurementLabel
          anchor={[0.5, 0, 0]}
          value={0.325}
          unit="m²"
          tint="#00ff00"
        />
      </TimelineVisibilityGroup>
      <TimelineVisibilityGroup id={keys[2]}>
        <SceneTextLabel
          label={{
            id: text.id,
            project_id: "fade-test",
            position: [0, 0.75, 0],
            format: "plain",
            line_mode: "multiline",
            text: "Room label",
            width_px: 70,
            max_height_px: 36,
          }}
        />
      </TimelineVisibilityGroup>
    </>,
  );
  const target = document.createElement("canvas");
  target.width = target.height = size;
  const pixels = target.getContext("2d", { willReadFrequently: true })!;
  // Sample only the current frame; transparent pixels must not reuse the previous seek.
  pixels.globalCompositeOperation = "copy";
  const owner = new ViewportTimelineFrame(scene, {
    container: null,
    invalidate: () => {},
    dispose: () => {},
    createCloud: () => {
      throw new Error("No splat objects in this fixture.");
    },
    createHighlightVolume: () => {
      throw new Error("No interactive scene highlights in this fixture.");
    },
  });
  const tick = () => new Promise(requestAnimationFrame);
  const badgeSelector = "[data-measurement-label], [data-scene-text-label]";
  try {
    for (
      let attempt = 0;
      attempt < 120 &&
      host.querySelectorAll(badgeSelector).length < keys.length;
      attempt++
    )
      await tick();
    const badges = [...host.querySelectorAll<HTMLElement>(badgeSelector)];
    if (badges.length !== keys.length)
      throw new Error("Native annotation badges did not mount.");
    const samples = [];
    for (const seconds of [0, 1, 2, 5, 6, 1]) {
      await tick();
      if (
        !owner.submit({
          source,
          elapsedSeconds: seconds,
          camera,
          capture: false,
          canDraw: () => true,
          draw() {
            renderer.render(scene, camera);
            pixels.drawImage(canvas, 0, 0);
          },
        })
      )
        throw new Error("Measurement frame was not admitted.");
      const colors = pixels.getImageData(0, 0, size, size).data;
      let red = 0;
      let green = 0;
      for (let index = 0; index < colors.length; index += 4) {
        red += colors[index];
        green += colors[index + 1];
      }
      samples.push({
        geometry: [red, green],
        badges: badges.map((badge) => [
          badge.hidden,
          Number(badge.style.opacity || 1),
        ]),
      });
    }
    return samples;
  } finally {
    owner.reset();
    root.unmount();
    renderer.dispose();
    host.remove();
  }
}
