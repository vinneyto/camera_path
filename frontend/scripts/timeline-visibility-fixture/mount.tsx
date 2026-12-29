import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { useLayoutEffect, useRef } from "react";
import { useFrame, useThree } from "@react-three/fiber";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  Raycaster,
  Vector3,
  WebGLRenderer,
  WebGLRenderTarget,
  type Camera,
  type Scene,
} from "three";
import type { SceneObject, VisibilityTrack } from "@camera-path/types/api";
import { useEditorActions } from "@camera-path/actions";
import {
  getGetProjectQueryKey,
  getGetCompiledTrajectoryQueryKey,
  getListSceneObjectsQueryKey,
} from "@camera-path/api/client/generated/client";
import { rememberProjectRevision } from "@camera-path/api/client/orval-fetch";
import { AuthProvider } from "@camera-path/api/identity/auth-provider";
import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
import { SceneModels } from "@camera-path/feature-scene-models/scene/scene";
import { slots as playback } from "@camera-path/feature-playback";
import { useOptionalRenderPipeline } from "@camera-path/render-pipeline";
import { findInteractiveSceneObject } from "@camera-path/scene-runtime/interaction/find-interactive-scene-object";
import { raycastSceneAtPointer } from "@camera-path/scene-runtime/interaction/raycast-scene-at-pointer";
import { offsetWorldMatrix } from "@camera-path/scene-runtime/interaction/offset-world-matrix";
import { viewportTimelinePlacements } from "@camera-path/scene-runtime/viewport/viewport-timeline-placements";
import { SparkGaussianRenderingBackend } from "@camera-path/scene-runtime/surface/adapters/spark/spark-gaussian-rendering-backend";
import { useSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { Slot, SlotProvider } from "@camera-path/slots";
import { createUserSettingsStore } from "@camera-path/store/user-settings-store";
import { UserSettingsStoreProvider } from "@camera-path/store/user-settings-store-provider";
import { useEditorStoreApi } from "@camera-path/store/store-provider";
import { ThemeProvider } from "@camera-path/ui-kit/theme/theme-provider";
import { ProjectProviders } from "@host/providers/project-providers";
import { SceneViewport } from "@host/ui/scene-editor/ui/scene-viewport";
import { SceneWebGpuViewport } from "@host/ui/scene-editor/ui/scene-webgpu-viewport";
import { HOVERABLE } from "@camera-path/render-pipeline";
import { createAdmissionProbe } from "./create-admission-probe";

const params = new URLSearchParams(location.search);
const persisted = params.has("project");
const projectId = params.get("project") ?? "visibility-fixture";
const gpu = params.has("webgpu");
const bare = params.has("bare");
const admission = params.get("admission");
const parentId = params.get("group") ?? "parent";
const client = new QueryClient({
  defaultOptions: { queries: { staleTime: Infinity, retry: false } },
});
const etag = new Headers({ ETag: '"7"' });
const base: SceneObject = {
  id: "parent",
  project_id: projectId,
  name: "Fixture parent",
  parent_id: null,
  position: [0, 0, 0],
  quaternion: [0, 0, 0, 1],
  scale: [1, 1, 1],
  sort_order: 0,
  visible: true,
  format: null,
  download_url: null,
  library_asset_id: null,
  library_asset_file_id: null,
};
const objects: SceneObject[] = [
  { ...base, group: true, visible: !admission },
  {
    ...base,
    id: "target",
    parent_id: "parent",
    position: [-1.6, 0, 0],
    ...(gpu
      ? { primitive: '{"type":"cube","color":"#ff3030"}' }
      : { format: "ply", download_url: "/timeline-test-red.ply" }),
  },
  {
    ...base,
    id: "control",
    position: [1.6, 0, 0],
    ...(gpu
      ? { primitive: '{"type":"cube","color":"#3030ff"}' }
      : { format: "ply", download_url: "/timeline-test-blue.ply" }),
  },
  {
    ...base,
    id: "child",
    parent_id: "parent",
    visible: false,
    primitive: '{"type":"cube","color":"#30ff30"}',
  },
];
const stagedOnly = ["target", "staged-blocker", "staged-hidden"];
if (admission === "show-successor")
  objects.push(
    {
      ...base,
      id: "staged-blocker",
      format: "ply",
      download_url: "/timeline-test-blocker.ply",
      position: [0, 20, 0],
    },
    {
      ...base,
      id: "staged-hidden",
      parent_id: "parent",
      visible: false,
      format: "ply",
      download_url: "/timeline-test-hidden.ply",
    },
  );
const sceneKey = getListSceneObjectsQueryKey(projectId);
const compiledKey = getGetCompiledTrajectoryQueryKey(projectId);
const initialObjects =
  admission === "show-successor"
    ? objects.filter(({ id }) => !stagedOnly.includes(id))
    : objects;
if (!persisted) {
  client.setQueryData(sceneKey, {
    data: initialObjects,
    status: 200,
    headers: etag,
  });
  client.setQueryData(getGetProjectQueryKey(projectId), {
    status: 200,
    headers: etag,
    data: { id: projectId, revision: 7 },
  });
  client.setQueryData(editorSessionQueryKey, {
    user_id: "fixture-editor",
    session_id: "fixture-session",
    username: "fixture-editor",
  });
  rememberProjectRevision(projectId, 7);
}
const track: VisibilityTrack = {
  property: "visible",
  enabled: true,
  target: { kind: "group", id: "parent" },
  keys: [
    { id: "hide", time_seconds: 1, value: false },
    { id: "show", time_seconds: 2, value: true },
  ],
};
const positions = {
  target: persisted ? -2 : -1.6,
  control: persisted ? 2 : 1.6,
  child: 0,
};
const hits: (string | undefined)[] = [];
const hitLeases: (() => boolean)[] = [];
let seek: (elapsed: number) => void = () => {
  throw new Error("Clock not mounted");
};
function source(mode: "initial" | "empty" | "exit" | "invalid", revision = 7) {
  if (persisted) throw new Error("The live HTTP fixture cannot inject tracks");
  const tracks =
    mode === "initial"
      ? [track]
      : mode === "empty"
        ? [{ ...track, enabled: false }]
        : mode === "invalid"
          ? [{ ...track, keys: [...track.keys].reverse() }]
          : undefined;
  client.setQueryData(compiledKey, {
    status: 200,
    headers: new Headers({ ETag: `"${revision}"` }),
    data: {
      project_id: projectId,
      revision,
      total_length: 0,
      duration_seconds: 3,
      position_segments: [],
      arc_length_table: [],
      motion_profile: { default_speed: 1, keyframes: [] },
      camera_track: {
        default_aim: { kind: "follow_path", direction: "forward" },
        default_orientation: { yaw_deg: 0, pitch_deg: 0, roll_deg: 0 },
        world_up: [0, 1, 0],
        keyframes: [],
        orientation_keyframes: [],
        depth_of_field_keyframes: [],
      },
      timeline: { duration_seconds: 3, visibility_tracks: tracks },
    },
  });
}
if (!persisted) source(bare || admission === "off" ? "exit" : "initial");

function NativeProbe() {
  const { gl, scene, camera } = useThree();
  const actions = useEditorActions();
  const store = useEditorStoreApi();
  const { backend, timelineVisibility, reviewAfter } = useSceneServices();
  const { events, frameCapture } = useViewportServices();
  const shown = useRef<object>(undefined);
  useLayoutEffect(() => {
    shown.current = reviewAfter;
  }, [reviewAfter]);
  const pipeline = useOptionalRenderPipeline();
  useFrame(() => {
    camera.position.set(0, 0, 6);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld(true);
  }, -3);
  useLayoutEffect(() => {
    seek = (elapsed) => actions.setPlaybackFrame({ elapsed, pathPosition: 0 });
    if (!admission) actions.setActiveTool("comment");
    const stopHits = events.subscribe("surfacePointerDown", ({ hit }) => {
      hits.push(hit.sceneObjectId);
      if (hit.groupCommentPlacement)
        hitLeases.push(hit.groupCommentPlacement.isCurrent);
    });
    let lastPixels: Record<string, number[]> | undefined;
    let draws = 0;
    const webgl = gl instanceof WebGLRenderer ? gl : undefined;
    const target = webgl ? new WebGLRenderTarget(128, 64) : undefined;
    const context = webgl?.getContext();
    const spark =
      backend instanceof SparkGaussianRenderingBackend
        ? backend.container
        : undefined;
    // JS fixture only: delay the real readback, not native update, sort or draw outputs.
    const readbackPort = spark as unknown as
      { readbackDepth: (options: unknown) => Promise<void> } | undefined;
    const readback = readbackPort?.readbackDepth;
    let release: (() => void) | undefined;
    let entered = false;
    function coords(x: number) {
      const p = new Vector3(x, 0, 0).project(camera);
      return [(p.x + 1) / 2, (1 - p.y) / 2];
    }
    function point(x: number) {
      const rect = gl.domElement.getBoundingClientRect();
      const [u, v] = coords(x);
      return [rect.left + u * rect.width, rect.top + v * rect.height] as const;
    }
    function points() {
      const rect = gl.domElement.getBoundingClientRect();
      return Object.fromEntries(
        Object.entries(positions).map(([id, x]) => {
          const [u, v] = coords(x);
          return [id, [rect.left + u * rect.width, rect.top + v * rect.height]];
        }),
      );
    }
    const stopWebGlDraw =
      webgl && context
        ? observeNativeDraw(webgl, scene, camera, () => {
            draws++;
            lastPixels = Object.fromEntries(
              Object.entries(positions).map(([id, x]) => {
                const [u, v] = coords(x);
                const pixel = new Uint8Array(4);
                context.readPixels(
                  Math.floor(u * context.drawingBufferWidth),
                  Math.floor((1 - v) * context.drawingBufferHeight),
                  1,
                  1,
                  context.RGBA,
                  context.UNSIGNED_BYTE,
                  pixel,
                );
                return [id, [...pixel]];
              }),
            );
          })
        : undefined;
    const stopGpuDraw = pipeline?.registerAfterRender?.(() => {
      draws++;
    });
    const raycaster = new Raycaster();
    raycaster.layers.enableAll();
    function pick([clientX, clientY]: readonly [number, number]) {
      return (
        findInteractiveSceneObject(
          raycastSceneAtPointer(
            raycaster,
            { scene, camera },
            gl.domElement.getBoundingClientRect(),
            { clientX, clientY },
          ),
          HOVERABLE,
        )?.userData.sceneObjectID ?? null
      );
    }
    const root = () => {
      let found: import("three").Object3D | undefined;
      scene.traverse((object) => {
        if (viewportTimelinePlacements.get(object) === "target") found = object;
      });
      if (!found) throw new Error("Target placement did not mount");
      return found;
    };
    const admissionProbe =
      admission &&
      createAdmissionProbe({
        admission,
        actions,
        client,
        initialObjects,
        objects,
        projectId,
        source,
        store,
        shown: () => shown.current,
        readNative: () => ({
          draws,
          pixels: lastPixels,
          elapsed: timelineVisibility?.readPresented()?.elapsedSeconds ?? null,
          sequence: frameCapture.readFrame()?.sequence,
        }),
      });
    const snapshot = () => {
      const frame = timelineVisibility?.readPresented();
      const rect = gl.domElement.getBoundingClientRect();
      const picks = Object.fromEntries(
        Object.entries(points()).map(([id, [clientX, clientY]]) => [
          id,
          findInteractiveSceneObject(
            raycastSceneAtPointer(raycaster, { scene, camera }, rect, {
              clientX,
              clientY,
            }),
            HOVERABLE,
          )?.userData.sceneObjectID ?? null,
        ]),
      );
      return {
        elapsed: frame?.elapsedSeconds ?? null,
        revision: frame?.revision ?? null,
        group: frame?.groups.get(parentId)?.visible ?? null,
        renderer: pipeline ? "webgpu" : "webgl",
        pixels: lastPixels,
        picks,
        draws,
        entered,
        sorting: spark?.sorting,
        autoUpdate: spark?.autoUpdate,
        nativeMembership: spark?.display.mapping.length,
        native: spark && {
          activeSplats: spark.activeSplats,
          mapping: spark.display.mapping.map(({ node, base, count }) => ({
            name: node.name,
            base,
            count,
            position: node.getWorldPosition(new Vector3()).toArray(),
          })),
        },
        saved: JSON.stringify(client.getQueryData(sceneKey)),
        hits: [...hits],
        liveHits: hitLeases.map((current) => current()),
        admission: admissionProbe ? admissionProbe.read() : undefined,
      };
    };
    Object.assign(window, {
      visibilityFixture: {
        snapshot,
        points,
        point,
        pickAt: (x: number) => pick(point(x)),
        // Same translation primitive as manual Explode, at the mounted model
        // root. This fixture does not emulate its handle UI.
        offsetTarget(dx: number) {
          const object = root();
          object.matrix.copy(
            offsetWorldMatrix(object.matrix, new Vector3(dx, 0, 0)),
          );
          object.updateWorldMatrix(true, true);
        },
        seek: (elapsed: number) => seek(elapsed),
        ...(admissionProbe
          ? {
              publishAdmission: admissionProbe.publish,
              applyAdmission: admissionProbe.apply,
            }
          : {}),
        play: (playing: boolean) => {
          actions.setPlaying(playing);
          return store.getState().playback.elapsed;
        },
        source: (mode: Parameters<typeof source>[0]) =>
          flushSync(() => source(mode)),
        hold() {
          if (!readbackPort || !readback || release)
            throw new Error("Spark hold unavailable");
          entered = false;
          const gate = Promise.withResolvers<void>();
          release = gate.resolve;
          readbackPort.readbackDepth = async function (options) {
            entered = true;
            await gate.promise;
            await readback.call(this, options);
          };
        },
        release() {
          if (readbackPort && readback) readbackPort.readbackDepth = readback;
          release?.();
          release = undefined;
        },
        offscreen() {
          if (!webgl || !target) throw new Error("No WebGL target");
          webgl.setRenderTarget(target);
          try {
            webgl.render(scene, camera);
          } finally {
            webgl.setRenderTarget(null);
          }
          return snapshot();
        },
      },
    });
    return () => {
      release?.();
      if (readbackPort && readback) readbackPort.readbackDepth = readback;
      stopWebGlDraw?.();
      target?.dispose();
      stopGpuDraw?.();
      stopHits();
      if (admissionProbe) admissionProbe.dispose();
    };
  }, [
    actions,
    backend,
    camera,
    events,
    frameCapture,
    gl,
    pipeline,
    scene,
    store,
    timelineVisibility,
  ]);
  return null;
}

function observeNativeDraw(
  renderer: WebGLRenderer,
  scene: Scene,
  camera: Camera,
  sample: () => void,
) {
  const native = renderer.render;
  const draw: typeof native = (graph, view) => {
    native.call(renderer, graph, view);
    if (
      renderer.getRenderTarget() === null &&
      graph === scene &&
      view === camera
    )
      sample();
  };
  renderer.render = draw;
  return () => {
    if (renderer.render === draw) renderer.render = native;
  };
}

function Fixture() {
  const Viewport = gpu ? SceneWebGpuViewport : SceneViewport;
  return (
    <>
      <Slot name="project.root" />
      <Viewport />
    </>
  );
}

const settings = createUserSettingsStore();
createRoot(document.getElementById("fixture")!).render(
  <QueryClientProvider client={client}>
    <AuthProvider>
      <ThemeProvider>
        <UserSettingsStoreProvider store={settings}>
          <ProjectProviders projectId={projectId}>
            <SlotProvider
              features={[
                playback,
                { project: { scene: [SceneModels, NativeProbe] } },
              ]}
            >
              <Fixture />
            </SlotProvider>
          </ProjectProviders>
        </UserSettingsStoreProvider>
      </ThemeProvider>
    </AuthProvider>
  </QueryClientProvider>,
);
