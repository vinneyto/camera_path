// @vitest-environment happy-dom
import { LidarCloud } from "@camera-path/feature-lidar/ui/lidar-cloud";
import {
  getGetCompiledTrajectoryQueryKey,
  getGetLidarTimelineQueryKey,
} from "@camera-path/api/client/generated/client";
import { FrameTrajectoryContext } from "@camera-path/api/resources/use-displayed-trajectory";
import { AuthProvider } from "@camera-path/api/identity/auth-provider";
import {
  createEditorStore,
  EditorStoreProvider,
  ResourceScopeProvider,
} from "@camera-path/store";
import type { LidarKeyframe } from "@camera-path/types/api";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { Object3D, Quaternion, Scene, Vector3, type Camera } from "three";
import { afterEach, expect, it, vi } from "vitest";
import { LidarScene } from "./scene";

const state = vi.hoisted(() => ({
  scene: null as unknown,
  frame: () => {},
  pose: null as unknown,
}));
vi.mock("@react-three/fiber", () => ({
  useThree: (selector: (value: unknown) => unknown) =>
    selector({ scene: state.scene }),
  useFrame: (callback: () => void) => {
    state.frame = callback;
  },
}));
const gpu = vi.hoisted(() => ({ backend: { createLidar: null as unknown } }));
vi.mock("@camera-path/scene-runtime/viewport/scene-services-provider", () => ({
  useSceneServices: () => ({ backend: gpu.backend }),
}));
vi.mock("@camera-path/scene-runtime/viewport/trajectory-pose-provider", () => ({
  useTrajectoryPose: () => ({ current: state.pose }),
}));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("uses the trajectory pose independently of the viewing camera and releases changed/removed sensors", () => {
  state.scene = new Scene();
  const q = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), 0.75);
  state.pose = {
    position: [10, 2, 3],
    orientation: q.toArray(),
    up: [0, 1, 0],
  };
  const sensors: Array<{
    object: Object3D;
    dispose: ReturnType<typeof vi.fn>;
    setPose: ReturnType<typeof vi.fn>;
  }> = [];
  const createLidar = vi.fn(() => {
    const sensor = {
      object: new Object3D(),
      update: vi.fn(),
      dispose: vi.fn(),
      setPose: vi.fn(),
    };
    sensors.push(sensor);
    return sensor;
  });
  gpu.backend.createLidar = createLidar;
  const props = {};
  const view = render(
    <StrictMode>
      <LidarCloud
        {...props}
        settings={{
          vertical_fov_deg: 60,
          horizontal_resolution: 512,
          vertical_resolution: 32,
        }}
      />
    </StrictMode>,
  );
  expect(sensors[0].dispose).toHaveBeenCalledOnce(); // Strict Mode replay owns a fresh sensor.
  act(() => state.frame());
  const camera = sensors[1].setPose.mock.calls[0][0] as Camera;
  expect(camera.position.toArray()).toEqual([10, 2, 3]);
  expect(camera.quaternion.toArray()).toEqual(q.toArray());
  expect((state.scene as Scene).children).toEqual([sensors[1].object]);
  // Both orbit and camera playback use this same component; only path position drives pose.
  view.rerender(
    <StrictMode>
      <LidarCloud
        {...props}
        settings={{
          vertical_fov_deg: 90,
          horizontal_resolution: 1024,
          vertical_resolution: 64,
        }}
      />
    </StrictMode>,
  );
  expect(sensors[1].dispose).toHaveBeenCalledOnce();
  expect(createLidar).toHaveBeenLastCalledWith({
    verticalFovDegrees: 90,
    horizontalResolution: 1024,
    verticalResolution: 64,
  });
  act(() => state.frame());
  expect(sensors[2].setPose).toHaveBeenCalledOnce();
  view.unmount();
  expect(sensors[2].dispose).toHaveBeenCalledOnce();
  expect((state.scene as Scene).children).toEqual([]);
});

it("only attaches sensors from the exact displayed frame, including held and projected overrides", async () => {
  const projectId = "lidar-native";
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(new Response(null, { status: 401 })),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, enabled: false } },
  });
  const store = createEditorStore();
  const scene = new Scene();
  state.scene = scene;
  const createLidar = vi.fn(() => ({
    object: new Object3D(),
    update: vi.fn(),
    dispose: vi.fn(),
    setPose: vi.fn(),
  }));
  gpu.backend.createLidar = createLidar;
  const trajectory = {
    project_id: projectId,
    revision: 6,
    position_segments: [{}],
  } as CompiledTrajectory;
  const keyframe = { id: "static", horizontal_resolution: 192 };
  const cache = (
    tag: string | null,
    settings: LidarKeyframe | null = keyframe,
  ) => {
    client.setQueryData(getGetLidarTimelineQueryKey(projectId), {
      status: 200,
      data: { lidar_keyframe: settings },
      headers: new Headers(tag ? { ETag: tag } : {}),
    });
  };
  client.setQueryData(getGetCompiledTrajectoryQueryKey(projectId), {
    status: 200,
    data: trajectory,
    headers: new Headers({ ETag: '"6"' }),
  });
  cache('"5"');
  const viewport = (
    frame: React.ContextType<typeof FrameTrajectoryContext>,
  ) => (
    <QueryClientProvider client={client}>
      <AuthProvider>
        <ResourceScopeProvider projectId={projectId}>
          <EditorStoreProvider store={store}>
            <FrameTrajectoryContext.Provider value={frame}>
              <LidarScene />
            </FrameTrajectoryContext.Provider>
          </EditorStoreProvider>
        </ResourceScopeProvider>
      </AuthProvider>
    </QueryClientProvider>
  );
  const drawn = { trajectory, readOnly: false, error: null };
  const view = render(viewport(drawn));
  expect(
    createLidar,
    "stale positive must never reach LidarCloud",
  ).not.toHaveBeenCalled();
  expect(scene.children).toEqual([]);

  act(() => cache('"6"'));
  await waitFor(() =>
    expect(createLidar).toHaveBeenLastCalledWith({
      horizontalResolution: 192,
      verticalFovDegrees: 60,
      verticalResolution: 32,
    }),
  );
  const canonical = scene.children[0];
  expect(canonical).toBeTruthy();

  // A held frame with its own authoritative snapshot does not take the newer
  // saved value, and an explicit empty proposal overrides that snapshot.
  const held = { ...trajectory, lidar_timeline: { lidar_keyframe: keyframe } };
  view.rerender(viewport({ trajectory: held, readOnly: true, error: null }));
  act(() => cache('"7"', { id: "new", horizontal_resolution: 256 }));
  expect(scene.children).toEqual([canonical]);
  view.rerender(
    viewport({
      ...drawn,
      readOnly: true,
      trajectory: { ...held, lidar_timeline: { lidar_keyframe: null } },
    }),
  );
  expect(scene.children).toEqual([]);
  expect(createLidar).toHaveBeenCalledTimes(1);

  // A legacy projection has no envelope: require the same project and exact
  // ETag before its static settings may bind to the native scene.
  view.rerender(viewport({ ...drawn, readOnly: true }));
  expect(scene.children).toEqual([]); // The only cached positive is newer.
  act(() => cache(null));
  view.rerender(viewport(drawn));
  expect(scene.children).toEqual([]);
  act(() => cache('"6"'));
  view.rerender(
    viewport({
      ...drawn,
      trajectory: { ...trajectory, project_id: "different-project" },
    }),
  );
  expect(scene.children).toEqual([]);
  view.rerender(
    viewport({ ...drawn, error: new Error("Compiled read failed") }),
  );
  expect(scene.children).toEqual([]);
  act(() => cache('"5"', null));
  view.rerender(viewport(drawn));
  expect(scene.children).toEqual([]);
  act(() => cache('"6"', null));
  expect(scene.children).toEqual([]);
  act(() => cache('"6"', { id: "returned", horizontal_resolution: 384 }));
  await waitFor(() =>
    expect(createLidar).toHaveBeenLastCalledWith({
      horizontalResolution: 384,
      verticalFovDegrees: 60,
      verticalResolution: 32,
    }),
  );
  expect(scene.children).toHaveLength(1);
  view.unmount();
  client.clear();
});
