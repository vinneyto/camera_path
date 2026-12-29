// @vitest-environment happy-dom
import {
  getGetCompiledTrajectoryQueryKey,
  getGetLidarTimelineQueryKey,
  getGetProjectQueryKey,
  getListAnchorsQueryKey,
  getListSceneObjectsQueryKey,
  type getCompiledTrajectoryResponseSuccess,
  type getLidarTimelineResponseSuccess,
  type getProjectResponseSuccess,
  type listSceneObjectsResponseSuccess,
} from "@camera-path/api/client/generated/client";
import {
  forgetProjectRevision,
  rememberAnnouncedProjectRevision,
} from "@camera-path/api/client/orval-fetch";
import type { CompiledTrajectory } from "@camera-path/types/api";
import type {
  PendingScenePreview,
  ScenePresentation,
} from "@camera-path/store/editor-store";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { useCanonicalViewportFrame } from "./use-canonical-viewport-frame";
import { AuthProvider } from "@camera-path/api/identity/auth-provider";

const activeProject = vi.hoisted(() => ({ id: "canonical-frame-test" }));
vi.mock("@camera-path/store", async (load) => ({
  ...(await load<typeof import("@camera-path/store")>()),
  useProjectId: () => activeProject.id,
}));
const projectId = "canonical-frame-test";
const sceneKey = getListSceneObjectsQueryKey(projectId);
const routeKey = getGetCompiledTrajectoryQueryKey(projectId);
const projectKey = getGetProjectQueryKey(projectId);
const scene = (revision: number): listSceneObjectsResponseSuccess => ({
  status: 200,
  headers: new Headers({ ETag: `"${revision}"` }),
  data: [],
});
const metadata = (revision: number): getProjectResponseSuccess => ({
  status: 200,
  headers: new Headers({ ETag: `"${revision}"` }),
  data: {
    id: projectId,
    name: "Project",
    revision,
    anchor_count: 0,
    segment_count: 0,
  },
});
const route = (
  revision: number,
  empty = false,
): getCompiledTrajectoryResponseSuccess => ({
  status: 200,
  headers: new Headers({ ETag: `"${revision}"` }),
  data: {
    project_id: projectId,
    revision,
    position_segments: empty ? [] : [{}],
  } as CompiledTrajectory,
});
let client: QueryClient;
function setup(
  props: Partial<Parameters<typeof useCanonicalViewportFrame>[0]> = {},
) {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise(() => {})),
  );
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const initialProps = {
    orbit: true,
    handoff: null,
    pending: null,
    review: null,
    ...props,
  };
  return {
    initialProps,
    ...renderHook(useCanonicalViewportFrame, {
      initialProps,
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>
          <AuthProvider>{children}</AuthProvider>
        </QueryClientProvider>
      ),
    }),
  };
}
afterEach(() => {
  cleanup();
  activeProject.id = projectId;
  client?.clear();
  forgetProjectRevision(projectId);
  vi.unstubAllGlobals();
});

it.each(["scene first", "route first"])(
  "requires paired successor evidence with %s, even with a drawn lagging route",
  async (order) => {
    const { result, initialProps, rerender } = setup();
    const oldRoute = route(8);
    const reviewedScene = scene(9);
    const newScene = scene(10);
    const newRoute = route(10, true);
    act(() => {
      client.setQueryData(sceneKey, reviewedScene);
      client.setQueryData(projectKey, metadata(9));
      client.setQueryData(routeKey, oldRoute);
    });
    await waitFor(() =>
      expect(result.current.savedTrajectory.data?.data).toBe(oldRoute.data),
    );
    expect(result.current.authoritativeTrajectory).toBeUndefined();
    const held: ScenePresentation = { objects: reviewedScene.data };
    const successor: ScenePresentation = { objects: newScene.data };
    const pending: PendingScenePreview = {
      presentation: successor,
      etag: '"10"',
      status: new Map(),
      before: null,
      rendered: false,
    };
    const props = {
      ...initialProps,
      pixelRequest: { requiresPresentation: true },
      handoff: {
        base: { etag: '"9"', objects: reviewedScene.data },
        held,
        heldTrajectory: oldRoute.data,
        successor,
      },
      pending,
    };
    const earlierFrame = result.current.evidenceCurrent;
    rememberAnnouncedProjectRevision(projectId, 10);
    expect(earlierFrame()).toBe(false);
    if (order === "scene first") client.setQueryData(sceneKey, newScene);
    else client.setQueryData(routeKey, newRoute);
    rerender(props);
    expect(result.current.successorCurrent).toBe(false);
    expect(result.current.canonicalBase).toBeUndefined();
    expect(result.current.capture).toBeUndefined();
    act(() => {
      if (order === "scene first") client.setQueryData(routeKey, newRoute);
      else client.setQueryData(sceneKey, newScene);
    });
    expect(result.current.successorCurrent).toBe(false);
    expect(result.current.canonicalBase).toBeUndefined();
    act(() => client.setQueryData(projectKey, metadata(10)));
    await waitFor(() => expect(result.current.successorCurrent).toBe(true));
    expect(result.current.canonicalBase).toEqual({
      etag: '"10"',
      objects: newScene.data,
      appearance: undefined,
    });
    expect(result.current.authoritativeTrajectory?.position_segments).toEqual(
      [],
    );
    expect(result.current.capture).toBeUndefined();
    const successorFrame = result.current.evidenceCurrent;
    act(() =>
      client
        .getQueryCache()
        .find({ queryKey: routeKey })!
        .setState({
          status: "error",
          error: new Error("Compiled refetch failed"),
        }),
    );
    expect(successorFrame()).toBe(false);
    await waitFor(() => expect(result.current.successorCurrent).toBe(false));
    expect(result.current.capture).toBeUndefined();
    rememberAnnouncedProjectRevision(projectId, 11);
    const newerRoute = route(11);
    act(() => {
      client.setQueryData(sceneKey, scene(11));
      client.setQueryData(projectKey, metadata(11));
      client.setQueryData(routeKey, newerRoute);
    });
    await waitFor(() =>
      expect(result.current.authoritativeTrajectory).toEqual(newerRoute.data),
    );
    expect(result.current.successorCurrent).toBe(false);
    rerender({ ...props, handoff: null, pending: null });
    expect(result.current.capture?.trajectory).toBe(
      result.current.authoritativeTrajectory,
    );
  },
);

it("keeps a mixed Apply held until the latest anchor list matches the scene and route", async () => {
  const { result, initialProps, rerender } = setup();
  const successor = { objects: [] };
  const next = 11;
  const anchorKey = getListAnchorsQueryKey(projectId);
  const anchorList = (etag: string) => ({
    status: 200,
    headers: new Headers({ ETag: etag }),
    data: [],
  });
  act(() => {
    client.setQueryData(sceneKey, scene(next));
    client.setQueryData(projectKey, metadata(next));
    client.setQueryData(routeKey, route(next));
    client.setQueryData(anchorKey, anchorList('"10"'));
  });
  rerender({
    ...initialProps,
    handoff: {
      base: { etag: '"10"', objects: [] },
      held: { objects: [] },
      heldTrajectory: route(10).data,
      heldAnchors: [],
      successor,
    },
    pending: {
      etag: '"11"',
      presentation: successor,
      status: new Map(),
      before: null,
      rendered: false,
    },
  });
  expect(result.current.successorCurrent).toBe(false);
  act(() => client.setQueryData(anchorKey, anchorList('W/"11"')));
  expect(result.current.successorCurrent).toBe(false);
  act(() => client.setQueryData(anchorKey, anchorList('"11"')));
  await waitFor(() => expect(result.current.successorCurrent).toBe(true));
  expect(result.current.authoritativeAnchors?.data).toEqual([]);
  const committed = result.current.evidenceCurrent;
  act(() =>
    client
      .getQueryCache()
      .find({ queryKey: anchorKey })!
      .setState({ status: "error", error: new Error("Anchors unavailable") }),
  );
  expect(committed()).toBe(false);
  await waitFor(() => expect(result.current.successorCurrent).toBe(false));
});

it("keeps paired visibility while fencing a granular successor on the exact LiDAR snapshot", async () => {
  const { result, initialProps, rerender } = setup();
  const lidarKey = getGetLidarTimelineQueryKey(projectId);
  const lidar = (
    revision: number,
    keyframe: getLidarTimelineResponseSuccess["data"]["lidar_keyframe"],
  ): getLidarTimelineResponseSuccess => ({
    status: 200,
    headers: scene(revision).headers,
    data: { lidar_keyframe: keyframe },
  });
  const readded = lidar(15, {
    id: "re-added",
    horizontal_resolution: 24,
    vertical_resolution: 8,
    vertical_fov_deg: 42,
  });
  const saved = route(13, true);
  saved.data.timeline = {
    duration_seconds: 10,
    camera_progress: null,
    visibility_tracks: [
      {
        property: "visible",
        target: { kind: "group", id: "assembly" },
        keys: [{ id: "hide", time_seconds: 2, value: false }],
      },
    ],
  };
  act(() => {
    client.setQueryData(sceneKey, scene(13));
    client.setQueryData(routeKey, saved);
    client.setQueryData(projectKey, metadata(13));
  });
  await waitFor(() =>
    expect(result.current.lastPairedTrajectory).toBe(saved.data),
  );
  const heldTrajectory = { ...saved.data, lidar_timeline: readded.data };
  const successor = { objects: [] };
  rememberAnnouncedProjectRevision(projectId, 15);
  act(() => {
    client.setQueryData(sceneKey, scene(15));
    client.setQueryData(routeKey, route(15));
    client.setQueryData(projectKey, metadata(14));
    client.setQueryData(lidarKey, lidar(14, null));
  });
  const props = {
    ...initialProps,
    handoff: {
      base: { etag: '"13"', objects: [] },
      held: { objects: [], trajectory: heldTrajectory },
      heldTrajectory,
      successor,
    },
    pending: {
      presentation: successor,
      etag: '"15"',
      status: new Map(),
      before: null,
      rendered: false,
    },
  };
  rerender(props);
  expect(result.current.successorCurrent).toBe(false);
  expect(result.current.authoritativeLidar).toBeUndefined();
  expect(result.current.lastPairedTrajectory).toBe(saved.data);
  act(() => client.setQueryData(lidarKey, lidar(15, undefined)));
  expect(result.current.successorCurrent).toBe(false);
  act(() => client.setQueryData(lidarKey, readded));
  expect(result.current.successorCurrent).toBe(false);
  act(() => client.setQueryData(projectKey, metadata(15)));
  await waitFor(() => expect(result.current.successorCurrent).toBe(true));
  expect(result.current.authoritativeLidar).toBe(client.getQueryData(lidarKey));
  expect(result.current.authoritativeLidar?.data).toEqual(readded.data);
  expect(result.current.authoritativeTrajectory?.revision).toBe(15);
  expect(result.current.lastPairedTrajectory).toBe(saved.data);
  const committed = result.current.evidenceCurrent;
  expect(committed()).toBe(true);
  // Change only the LiDAR cache after React committed, but before submission.
  const empty = lidar(15, null);
  client.setQueryData(lidarKey, empty);
  expect(committed()).toBe(false);
  await waitFor(() =>
    expect(result.current.authoritativeLidar?.data.lidar_keyframe).toBeNull(),
  );
  expect(result.current.successorCurrent).toBe(true);
  const emptyFrame = result.current.evidenceCurrent;
  act(() =>
    client
      .getQueryCache()
      .find({ queryKey: lidarKey })!
      .setState({
        status: "error",
        error: new Error("LiDAR refetch failed"),
      }),
  );
  expect(emptyFrame()).toBe(false);
  await waitFor(() => expect(result.current.successorCurrent).toBe(false));
  rerender({
    ...props,
    handoff: {
      ...props.handoff,
      held: { objects: [], trajectory: saved.data },
      heldTrajectory: saved.data,
    },
  });
  expect(result.current.successorCurrent).toBe(true);
  expect(result.current.authoritativeLidar).toBeUndefined();
  rerender({ ...initialProps, handoff: null, pending: null });
  await waitFor(() =>
    expect(result.current.lastPairedTrajectory?.revision).toBe(15),
  );
  expect(
    result.current.lastPairedTrajectory?.timeline?.visibility_tracks,
  ).toBeUndefined();
});

it("distinguishes an empty saved route from pending and failed data", async () => {
  const first = { requiresPresentation: true };
  const { result, initialProps, rerender } = setup({ pixelRequest: first });
  const canonicalScene = scene(8);
  act(() => client.setQueryData(sceneKey, canonicalScene));
  await waitFor(() =>
    expect(result.current.sceneObjects.data).toBe(canonicalScene),
  );
  expect(result.current.capture).toBeUndefined();
  const empty = route(8, true);
  act(() => {
    client.setQueryData(projectKey, metadata(8));
    client.setQueryData(routeKey, empty);
  });
  await waitFor(() =>
    expect(result.current.capture?.trajectory).toBe(empty.data),
  );
  const retired = result.current.evidenceCurrent;
  const routeQuery = client.getQueryCache().find({ queryKey: routeKey })!;
  act(() =>
    routeQuery.setState({
      status: "error",
      error: new Error("late route failure"),
    }),
  );
  // Synchronous frame fence works even before React delivers the error.
  expect(retired()).toBe(false);
  await waitFor(() => expect(result.current.capture).toBeUndefined());
  const next = { requiresPresentation: true };
  rerender({ ...initialProps, pixelRequest: next });
  expect(result.current.capture).toBeUndefined();
  const awaitingCoherentReads = result.current.evidenceCurrent;
  act(() => {
    rememberAnnouncedProjectRevision(projectId, 9);
    client.setQueryData(routeKey, empty); // delayed 200 at 8 is not a recovery
  });
  expect(awaitingCoherentReads()).toBe(false);
  expect(result.current.capture).toBeUndefined();
  expect(result.current.authoritativeTrajectory).toBeUndefined();
  const recoveredRoute = route(9, true);
  act(() => {
    client.setQueryData(routeKey, recoveredRoute);
    client.setQueryData(sceneKey, scene(9));
    client.setQueryData(projectKey, metadata(9));
  });
  await waitFor(() =>
    expect(result.current.capture?.trajectory).toEqual(recoveredRoute.data),
  );
  expect(result.current.evidenceCurrent()).toBe(true);
  expect(retired()).toBe(false);
});

it.each(["scene", "project"] as const)(
  "admits the comparison base when %s arrives last, with the same route and request",
  async (last) => {
    const presentation: ScenePresentation = { objects: [] };
    const pending: PendingScenePreview = {
      presentation,
      etag: '"8"',
      status: new Map(),
      before: null,
      rendered: true,
    };
    const pixelRequest = {
      requiresPresentation: false,
      comment: {
        presentation,
        isCurrent: () => true,
        subscribe: () => () => {},
      },
    };
    const { result } = setup({ pending, pixelRequest });
    const savedRoute = route(8, true);
    const savedScene = scene(8);
    act(() => {
      client.setQueryData(routeKey, savedRoute);
      if (last === "scene") client.setQueryData(projectKey, metadata(8));
      else client.setQueryData(sceneKey, savedScene);
    });
    await waitFor(() =>
      expect(result.current.authoritativeTrajectory).toBe(savedRoute.data),
    );
    expect(result.current.canonicalBase).toBeUndefined();
    expect(result.current.capture).toBeUndefined();
    act(() => {
      if (last === "scene") client.setQueryData(sceneKey, savedScene);
      else client.setQueryData(projectKey, metadata(8));
    });
    await waitFor(() =>
      expect(result.current.canonicalBase?.objects).toBe(savedScene.data),
    );
    expect(result.current.authoritativeTrajectory).toBe(savedRoute.data);
    expect(result.current.capture).toBeUndefined(); // never stage saved pixels for After
    expect(result.current.evidenceCurrent()).toBe(true);
  },
);

it.each(["scene", "project"] as const)(
  "retires %s error/eviction and a newer revision without changing the displayed route",
  async (resource) => {
    const { result } = setup({ pixelRequest: { requiresPresentation: false } });
    const savedRoute = route(8, true);
    const savedScene = scene(8);
    const savedProject = metadata(8);
    act(() => {
      client.setQueryData(routeKey, savedRoute);
      client.setQueryData(sceneKey, savedScene);
      client.setQueryData(projectKey, savedProject);
    });
    await waitFor(() =>
      expect(result.current.capture?.objects).toBe(savedScene.data),
    );
    const key = resource === "scene" ? sceneKey : projectKey;
    const query = client.getQueryCache().find({ queryKey: key })!;
    const health = result.current.evidenceCurrent;
    act(() =>
      query.setState({ status: "error", error: new Error("retained data") }),
    );
    expect(health()).toBe(false); // action-time fence, not React commit timing
    await waitFor(() => expect(result.current.capture).toBeUndefined());
    const restore = () => {
      if (resource === "scene") client.setQueryData(sceneKey, savedScene);
      else client.setQueryData(projectKey, savedProject);
    };
    act(restore);
    await waitFor(() =>
      expect(result.current.capture?.objects).toBe(savedScene.data),
    );
    act(() => client.removeQueries({ queryKey: key, exact: true }));
    await waitFor(() => expect(result.current.capture).toBeUndefined());
    act(restore);
    await waitFor(() =>
      expect(result.current.capture?.objects).toBe(savedScene.data),
    );

    act(() => rememberAnnouncedProjectRevision("unrelated-project", 50));
    expect(result.current.capture?.objects).toBe(savedScene.data);
    forgetProjectRevision("unrelated-project");
    const beforeAnnouncement = result.current.evidenceCurrent;
    act(() => rememberAnnouncedProjectRevision(projectId, 9)); // no QueryCache write
    expect(beforeAnnouncement()).toBe(false);
    await waitFor(() => expect(result.current.capture).toBeUndefined());
    act(() => {
      client.setQueryData(sceneKey, scene(9));
      client.setQueryData(projectKey, metadata(8));
    });
    expect(result.current.capture).toBeUndefined();
    act(() => client.setQueryData(projectKey, metadata(9)));
    await waitFor(() => expect(result.current.canonicalBase?.etag).toBe('"9"'));
    expect(result.current.savedTrajectory.data?.data).toBe(savedRoute.data);
    expect(result.current.authoritativeTrajectory).toBeUndefined();
  },
);

it("does not use a previous project's evidence after the active project changes", async () => {
  const { result, initialProps, rerender } = setup({
    pixelRequest: { requiresPresentation: false },
  });
  act(() => {
    client.setQueryData(sceneKey, scene(8));
    client.setQueryData(projectKey, metadata(8));
  });
  await waitFor(() => expect(result.current.canonicalBase?.etag).toBe('"8"'));
  activeProject.id = "another-canonical-project";
  rerender({ ...initialProps, pixelRequest: { requiresPresentation: false } });
  expect(result.current.capture).toBeUndefined();
  act(() => {
    client.setQueryData(sceneKey, scene(9));
    client.setQueryData(projectKey, metadata(9));
  });
  expect(result.current.capture).toBeUndefined();
  const nextProject = metadata(1);
  act(() => {
    client.setQueryData(
      getListSceneObjectsQueryKey(activeProject.id),
      scene(1),
    );
    client.setQueryData(getGetProjectQueryKey(activeProject.id), {
      ...nextProject,
      data: { ...nextProject.data, id: activeProject.id },
    });
  });
  await waitFor(() => expect(result.current.canonicalBase?.etag).toBe('"1"'));
});

it("does not gate a geometry-only Apply or ordinary orbit annotation on an unavailable route", async () => {
  const ordinary = { requiresPresentation: false };
  const { result, initialProps, rerender } = setup({ pixelRequest: ordinary });
  const saved = scene(8);
  act(() => {
    client.setQueryData(projectKey, metadata(8));
    client.setQueryData(sceneKey, saved);
  });
  await waitFor(() => expect(result.current.capture?.objects).toBe(saved.data));
  expect(result.current.capture?.trajectory).toBeUndefined();
  const successor = { objects: saved.data };
  rerender({
    ...initialProps,
    handoff: {
      base: { etag: '"7"', objects: [] },
      held: { objects: [] },
      heldTrajectory: null,
      successor,
    },
    pending: {
      etag: '"8"',
      presentation: successor,
      rendered: false,
      status: new Map(),
      before: null,
    },
  });
  expect(result.current.capture).toBeUndefined();
  expect(result.current.successorCurrent).toBe(true);
  expect(result.current.authoritativeTrajectory).toBeUndefined();
});

it("keeps a camera annotation fenced if its pending projection is retired", async () => {
  const pixels = { requiresPresentation: false };
  const { result, initialProps, rerender } = setup({
    pixelRequest: pixels,
    pending: {
      etag: '"8"',
      presentation: { objects: [], trajectory: route(8).data },
      rendered: false,
      status: new Map(),
      before: null,
    },
  });
  act(() => {
    client.setQueryData(projectKey, metadata(8));
    client.setQueryData(sceneKey, scene(8));
  });
  await waitFor(() =>
    expect(result.current.sceneObjects.data?.status).toBe(200),
  );
  expect(result.current.capture).toBeUndefined();
  rerender({ ...initialProps, pending: null });
  expect(result.current.capture).toBeUndefined();
  // A route response whose body and strong ETag disagree is not evidence.
  act(() =>
    client.setQueryData(routeKey, {
      ...route(7, true),
      headers: scene(8).headers,
    }),
  );
  expect(result.current.capture).toBeUndefined();
  // A distinct ordinary request is not burdened with the retired projection.
  rerender({
    ...initialProps,
    pending: null,
    pixelRequest: { requiresPresentation: false },
  });
  expect(result.current.capture?.trajectory).toBeUndefined();
  expect(result.current.capture).toBeDefined();
});

it("does not copy a newer scene using retained or lagging viewport appearance", async () => {
  const { result } = setup({ pixelRequest: { requiresPresentation: false } });
  act(() => {
    client.setQueryData(sceneKey, scene(9));
    client.setQueryData(projectKey, metadata(8));
  });
  expect(result.current.capture).toBeUndefined();
  const appearance = {
    background: { light: "#d8c8b7" },
    vignette: { enabled: true },
  };
  const fresh = metadata(9);
  act(() =>
    client.setQueryData(projectKey, {
      ...fresh,
      data: { ...fresh.data, viewport_appearance: appearance },
    }),
  );
  await waitFor(() =>
    expect(result.current.capture?.appearance).toEqual(appearance),
  );
  const drawn = result.current.evidenceCurrent;
  act(() =>
    client
      .getQueryCache()
      .find({ queryKey: projectKey })!
      .setState({
        status: "error",
        error: new Error("Project read failed"),
      }),
  );
  expect(drawn()).toBe(false);
  await waitFor(() => expect(result.current.capture).toBeUndefined());
});
