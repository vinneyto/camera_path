// @vitest-environment happy-dom
import {
  createEditorActions,
  EditorActionsProvider,
} from "@camera-path/actions";
import { forgetProjectRevision } from "@camera-path/api/client/orval-fetch";
import type { EditorSettingsAuth } from "@camera-path/api/identity/create-editor-settings-auth";
import { projectKeys } from "@camera-path/api/project/project-keys";
import { readSceneReviewCanonical } from "@camera-path/api/resources/read-scene-review-canonical";
import { slots as playback } from "@camera-path/feature-playback";
import { SlotProvider } from "@camera-path/slots";
import {
  createEditorStore,
  EditorStoreProvider,
  ResourceScopeProvider,
} from "@camera-path/store";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  CancelledError,
  focusManager,
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ProjectWorkspace } from "./project-workspace";

vi.mock("@camera-path/store", async (original) => ({
  ...(await original<typeof import("@camera-path/store")>()),
  useUserSettings: () => ({ ready: true, webGpuTileRenderer: false }),
}));
vi.mock("@camera-path/api/resources/use-comment-updates", () => ({
  useCommentUpdates: () => {},
}));
vi.mock("@camera-path/api/identity/auth-provider", () => ({
  useAuth: () => ({ editorSettingsAuth: session }),
}));
vi.mock("./project-comment-route", () => ({ ProjectCommentRoute: () => null }));
vi.mock("./use-clear-scene-selection-on-escape", () => ({
  useClearSceneSelectionOnEscape: () => {},
}));
vi.mock("@host/ui/project-workspace/ui/project-header", () => ({
  ProjectHeader: ({ revision }: { revision: number }) => (
    <h1>Revision {revision}</h1>
  ),
}));
vi.mock("./scene-viewport-container", () => ({
  SceneViewportContainer: () => <div data-testid="scene" />,
}));

class RevisionStream extends EventTarget {
  static readonly CLOSED = 2;
  static current: RevisionStream | undefined;
  static count = 0;
  readyState = 1;
  constructor(readonly url: string) {
    super();
    RevisionStream.count++;
    RevisionStream.current = this;
  }
  close() {
    this.readyState = RevisionStream.CLOSED;
  }
  publish(revision: number) {
    if (this.readyState === RevisionStream.CLOSED) return;
    this.dispatchEvent(
      new MessageEvent("project-revision", {
        data: JSON.stringify({ revision }),
      }),
    );
  }
}

let scope: EditorSettingsAuth = { kind: "guest" };
const listeners = new Set<() => void>();
const session = {
  read: () => scope,
  subscribe: (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};

function setSessionScope(next: EditorSettingsAuth) {
  scope = next;
  listeners.forEach((listener) => listener());
}

const project = "workspace-lidar";
const other = "another-workspace";
const pin = "applied-pin";
const key = (
  resource: Exclude<keyof typeof projectKeys, "all" | "list" | "commentThread">,
  id = project,
) => projectKeys[resource](id);

function mount({
  cold = false,
  resource = "lidar",
  status = 503,
  alsoFailCompiled = false,
  retainEquivalentLidar = false,
  applyCase = false,
  initialLidarGate,
  initialLidarRetry,
  initialLidarEmpty = false,
  lidarFocusRevalidation = false,
  strict = false,
}: {
  cold?: boolean;
  resource?: "lidar" | "anchors";
  status?: number;
  alsoFailCompiled?: boolean;
  retainEquivalentLidar?: boolean;
  applyCase?: boolean;
  initialLidarGate?: Promise<void>;
  initialLidarRetry?: number;
  initialLidarEmpty?: boolean;
  lidarFocusRevalidation?: boolean;
  strict?: boolean;
} = {}) {
  let revision = 1;
  let fault = cold ? status : 0;
  let nextFault = initialLidarRetry;
  let readingApply = false;
  let releaseLidarReads: Promise<void> | undefined;
  let releasePositiveLidar = initialLidarGate;
  let lidarReads = 0;
  const failures: string[] = [];
  const payloads = {
    detail: () => ({ id: project, name: "Project", revision }),
    anchors: () => [],
    scenePoints: () => [],
    segments: () => ({ segments: [] }),
    speed: () => ({ default_speed: 1 }),
    aim: () => ({ default_aim: {} }),
    orientation: () => ({ default_orientation: {} }),
    depthOfField: () => ({ keyframes: {} }),
    lidar: () => ({
      lidar_keyframe:
        revision === 1 && !applyCase && !initialLidarEmpty
          ? { name: "old" }
          : null,
    }),
    chat: () => [],
    trajectory: () => ({
      project_id: project,
      revision,
      total_length: 0,
      duration_seconds: 120,
      position_segments: [],
      arc_length_table: [],
      warnings: [],
      motion_profile: { default_speed: 1, keyframes: [] },
      camera_track: {
        default_aim: { kind: "follow_path", direction: "forward" },
        default_orientation: { yaw_deg: 0, pitch_deg: 0, roll_deg: 0 },
        keyframes: [],
        orientation_keyframes: [],
        depth_of_field_keyframes: [],
        world_up: [0, 1, 0],
      },
      ...(applyCase && {
        timeline: {
          duration_seconds: 120,
          camera_progress: null,
          orientation: "legacy",
          depth_of_field:
            revision < 3
              ? {
                  kind: "depth_of_field",
                  keys: [{ id: "focus", time_seconds: 2, bokeh_scale: 8 }],
                }
              : "legacy",
        },
      }),
    }),
  };
  const routes = new Map<string, () => unknown>(
    Object.entries(payloads).map(([name, payload]) => [
      key(name as keyof typeof payloads)[0],
      payload,
    ]),
  );
  vi.stubGlobal("EventSource", RevisionStream);
  vi.stubGlobal("fetch", async (path: string) => {
    if (path === key("lidar")[0] && !readingApply) lidarReads++;
    if (fault && alsoFailCompiled && path === key("trajectory")[0]) {
      return Response.json(
        { detail: "Compiled trajectory unavailable" },
        { status: 502 },
      );
    }
    if (fault && !readingApply && path === key(resource)[0]) {
      await releaseLidarReads;
      failures.push(path);
      const current = fault;
      if (nextFault !== undefined) {
        fault = nextFault;
        nextFault = undefined;
      }
      return Response.json(
        { detail: `Read failed: ${current}` },
        { status: current },
      );
    }
    if (!readingApply && path === key("lidar")[0] && releasePositiveLidar)
      await releasePositiveLidar;
    const data =
      path === projectKeys.commentThread(project, pin)[0]
        ? { pin: { id: pin }, messages: [] }
        : (routes.get(path)?.() ?? []);
    return Response.json(data, {
      headers: { ETag: `"${revision}"` },
    });
  });
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: 1,
        retryDelay: 0,
        staleTime: 10_000,
        refetchOnWindowFocus: false,
      },
    },
  });
  if (lidarFocusRevalidation)
    client.setQueryDefaults(key("lidar"), { refetchOnWindowFocus: true });
  if (retainEquivalentLidar)
    client.setQueryDefaults(key("lidar"), {
      structuralSharing: (old, next) => {
        const headers = (response: unknown) =>
          (response as { headers?: Headers } | undefined)?.headers;
        return old && headers(old)?.get("ETag") === headers(next)?.get("ETag")
          ? old
          : next;
      },
    });
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const view = (id: string, generation = 0) => (
    <QueryClientProvider client={client}>
      <ResourceScopeProvider projectId={id}>
        <EditorStoreProvider store={store}>
          <EditorActionsProvider actions={actions}>
            <SlotProvider features={[playback]}>
              <ProjectWorkspace
                key={generation}
                projectId={id}
                commentEventsOrigin={null}
              />
            </SlotProvider>
          </EditorActionsProvider>
        </EditorStoreProvider>
      </ResourceScopeProvider>
    </QueryClientProvider>
  );
  const tree = view(project);
  const { rerender } = render(strict ? <StrictMode>{tree}</StrictMode> : tree);
  return {
    client,
    failures,
    store,
    lidarReads: () => lidarReads,
    holdLidarFailures(release: Promise<void>) {
      releaseLidarReads = release;
    },
    holdPositiveLidar(release: Promise<void>) {
      releasePositiveLidar = release;
    },
    async publishAppliedRevision(next: number) {
      revision = next;
      readingApply = true;
      let canonical;
      try {
        canonical = await readSceneReviewCanonical(client, project, pin, {
          includeTrajectory: true,
          includeLidar: true,
          permission: () => true,
        });
      } finally {
        readingApply = false;
      }
      expect(canonical.etag).toBe(`"${next}"`);
      await canonical.publish();
    },
    failNext: () => {
      fault = status;
    },
    setFault: (first: number, retry?: number) => {
      fault = first;
      nextFault = retry;
    },
    remount: () => rerender(view(project, 1)),
    evictLidarAndRemount() {
      rerender(null);
      client.removeQueries({ queryKey: key("lidar"), exact: true });
      rerender(view(project, 1));
    },
    publish: (next: number) => {
      revision = next;
      act(() => RevisionStream.current?.publish(next));
    },
    recover: () => {
      fault = 0;
    },
    switchProject: () => {
      // The next project has no prior LiDAR success, even though the old one does.
      vi.stubGlobal("fetch", async (path: string) => {
        if (path === key("lidar", other)[0]) {
          return Response.json(
            { detail: "Other LiDAR unavailable" },
            { status: 503 },
          );
        }
        if (path === key("detail", other)[0]) {
          return Response.json({ id: other, name: "Other", revision: 1 });
        }
        const route = path.replace(other, project);
        return Response.json(routes.get(route)?.() ?? []);
      });
      rerender(view(other));
    },
  };
}

afterEach(() => {
  cleanup();
  focusManager.setFocused(undefined);
  onlineManager.setOnline(true);
  forgetProjectRevision(project);
  forgetProjectRevision(other);
  RevisionStream.current = undefined;
  RevisionStream.count = 0;
  scope = { kind: "guest" };
  vi.unstubAllGlobals();
});

it("keeps the mounted scene and same revision stream after a cached LiDAR 503 exhausts its retry", async () => {
  const { client, failures, failNext, publish, recover, switchProject } =
    mount();
  const scene = await screen.findByTestId("scene");
  const stream = RevisionStream.current!;
  expect(stream.url).toBe(`/api/v1/projects/${project}/events`);
  failNext();
  publish(2);
  await waitFor(() => {
    expect(client.getQueryState(key("lidar"))).toMatchObject({
      status: "error",
      fetchStatus: "idle",
      fetchFailureCount: 2,
    });
  });
  expect(failures.length).toBeGreaterThanOrEqual(2);
  expect(client.getQueryData(key("lidar"))).toMatchObject({
    data: { lidar_keyframe: { name: "old" } },
  });
  expect(
    screen.queryByTestId("scene"),
    "mounted scene after LiDAR retry exhaustion",
  ).toBe(scene);
  expect(stream.readyState).toBe(1);
  expect(RevisionStream.current).toBe(stream);
  recover();
  publish(3);
  await waitFor(() => {
    const response = client.getQueryData<{ headers: Headers; data: unknown }>(
      key("lidar"),
    );
    expect(response?.headers.get("ETag")).toBe('"3"');
    expect(response?.data).toEqual({ lidar_keyframe: null });
  });
  expect(await screen.findByText("Revision 3")).toBeTruthy();
  expect(screen.getByTestId("scene")).toBe(scene);
  switchProject();
  expect(await screen.findByText("Other LiDAR unavailable")).toBeTruthy();
  expect(screen.queryByTestId("scene")).toBeNull();
  expect(stream.readyState).toBe(RevisionStream.CLOSED);
});

it.each([
  ["lidar", 401],
  ["lidar", 403],
  ["lidar", 404],
  ["anchors", 503],
] as const)(
  "does not ignore %s background HTTP %i with cached data",
  async (resource, status) => {
    const { failNext, publish } = mount({ resource, status });
    await screen.findByTestId("scene");
    const stream = RevisionStream.current!;
    failNext();
    publish(2);
    expect(await screen.findByText(`Read failed: ${status}`)).toBeTruthy();
    expect(screen.queryByTestId("scene")).toBeNull();
    expect(stream.readyState).toBe(RevisionStream.CLOSED);
  },
);

it("does not admit an initial LiDAR 503 before a successful read", async () => {
  const { failures } = mount({ cold: true });
  expect(screen.queryByTestId("scene")).toBeNull();
  expect(await screen.findByText("Read failed: 503")).toBeTruthy();
  expect(failures).toHaveLength(2);
  expect(RevisionStream.current).toBeUndefined();
});

it("does not treat a simultaneous compiled trajectory failure as an isolated LiDAR outage", async () => {
  const { failNext, publish } = mount({ alsoFailCompiled: true });
  await screen.findByTestId("scene");
  failNext();
  publish(2);
  expect(
    await screen.findByText("Compiled trajectory unavailable"),
  ).toBeTruthy();
  expect(screen.queryByTestId("scene")).toBeNull();
});

it.each([false, true])(
  "holds a LiDAR denial across same-project remount (503 on the denial's own retry: %s)",
  async (retry503) => {
    const { client, failures, setFault, remount } = mount();
    await screen.findByTestId("scene");
    const firstStream = RevisionStream.current!;
    setFault(403, retry503 ? 503 : undefined);
    const lidar = { queryKey: key("lidar"), exact: true };
    await act(async () => {
      await client.invalidateQueries(lidar);
    });
    expect(client.getQueryState(key("lidar"))).toMatchObject({
      status: "error",
      fetchStatus: "idle",
      fetchFailureCount: 2,
    });
    if (!retry503) await screen.findByText("Read failed: 403");
    expect(
      screen.queryByTestId("scene"),
      "the first denial must close the workspace even if its own retry is a 503",
    ).toBeNull();
    expect(firstStream.readyState).toBe(RevisionStream.CLOSED);
    const before = failures.length;
    setFault(503);
    remount();
    await waitFor(() => {
      expect(failures).toHaveLength(before + 2);
      expect(client.getQueryState(key("lidar"))).toMatchObject({
        status: "error",
        fetchStatus: "idle",
      });
    });
    expect(
      screen.queryByTestId("scene"),
      "a 503 must not overwrite the LiDAR denial",
    ).toBeNull();
    expect(RevisionStream.count).toBe(1);
    // A manual cache publish is not a new successful request for this scope.
    await act(async () => {
      client.setQueryData(key("lidar"), {
        status: 200,
        data: { lidar_keyframe: null },
        headers: new Headers({ ETag: '"1"' }),
      });
    });
    expect(screen.queryByTestId("scene")).toBeNull();
    expect(RevisionStream.count).toBe(1);
    setFault(0);
    await act(async () => {
      await client.invalidateQueries(lidar);
    });
    expect(await screen.findByTestId("scene")).toBeTruthy();
    expect(RevisionStream.count).toBe(2);
    expect(client.getQueryState(key("lidar"))?.status).toBe("success");
  },
);

it("does not borrow a LiDAR success from a prior session to survive a 503", async () => {
  const { client, setFault, remount } = mount();
  await screen.findByTestId("scene");
  setFault(503);
  await act(async () => {
    await client.invalidateQueries({ queryKey: key("lidar"), exact: true });
  });
  expect(screen.getByTestId("scene")).toBeTruthy();
  act(() => {
    scope = { kind: "editor", sessionId: "replacement" };
    listeners.forEach((listener) => listener());
  });
  remount();
  expect(await screen.findByText("Read failed: 503")).toBeTruthy();
  expect(screen.queryByTestId("scene")).toBeNull();
  expect(RevisionStream.count).toBe(1);
});

it("keeps isolated 503 recovery with structurally shared same-revision 200s", async () => {
  const { client, setFault } = mount({ retainEquivalentLidar: true });
  const scene = await screen.findByTestId("scene");
  const lidar = { queryKey: key("lidar"), exact: true };
  const cached = client.getQueryData(key("lidar"));
  await act(async () => {
    await client.invalidateQueries(lidar);
  });
  expect(client.getQueryData(key("lidar"))).toBe(cached);
  setFault(503);
  await act(async () => {
    await client.invalidateQueries(lidar);
  });
  await waitFor(() =>
    expect(client.getQueryState(key("lidar"))?.error).toMatchObject({
      status: 503,
    }),
  );
  expect(screen.queryByTestId("scene")).toBe(scene);
  expect(RevisionStream.count).toBe(1);
});

it("keeps accepted LiDAR authority through the Apply publisher and an isolated terminal 503", async () => {
  const {
    client,
    store,
    lidarReads,
    failures,
    publishAppliedRevision,
    publish,
    setFault,
    holdLidarFailures,
  } = mount({ applyCase: true });
  const scene = await screen.findByTestId("scene");
  const stream = RevisionStream.current!;
  const lidar = key("lidar");
  const initial = client.getQueryState<{ headers: Headers }>(lidar)!;
  expect(initial.data?.headers.get("ETag")).toBe('"1"');
  const beforeApplyReads = lidarReads();
  const held = Promise.withResolvers<void>();
  holdLidarFailures(held.promise);
  await act(async () => {
    await publishAppliedRevision(2);
    setFault(503);
  });
  const applied = client.getQueryState<{ headers: Headers }>(lidar)!;
  expect(applied.data?.headers.get("ETag")).toBe('"2"');
  expect(applied.dataUpdateCount).toBe(initial.dataUpdateCount + 1);
  const play = await screen.findByRole("button", { name: "Play" });
  fireEvent.click(play);
  await waitFor(() =>
    expect(store.getState().playback.elapsed).toBeGreaterThan(0),
  );
  publish(3);
  try {
    await waitFor(() =>
      expect(
        client
          .getQueryData<{ headers: Headers }>(key("trajectory"))
          ?.headers.get("ETag"),
      ).toBe('"3"'),
    );
  } finally {
    await act(async () => held.resolve());
  }
  await waitFor(() =>
    expect(client.getQueryState(lidar)).toMatchObject({
      status: "error",
      fetchStatus: "idle",
      fetchFailureCount: 2,
      error: { status: 503 },
    }),
  );
  expect(failures.length).toBeGreaterThanOrEqual(2);
  expect(
    client.getQueryData<{ headers: Headers }>(lidar)?.headers.get("ETag"),
  ).toBe('"2"');
  expect(
    screen.queryByTestId("scene"),
    "Apply publication must not erase the accepted HTTP authority",
  ).toBe(scene);
  expect(RevisionStream.current).toBe(stream);
  expect(stream.readyState).toBe(1);
  expect(RevisionStream.count).toBe(1);
  const pause = screen.getByRole("button", { name: "Pause" });
  expect(document.querySelector("[data-project-timeline]")).toBeNull();
  const workspace = scene.closest("main")!;
  expect(workspace.style.getPropertyValue("--project-bottom-overlay")).toBe(
    "0px",
  );
  expect(workspace.style.getPropertyValue("--project-timeline-inset")).toBe("");
  const frozen = store.getState().playback;
  expect(frozen.playing).toBe(true);
  await act(async () => {
    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    );
  });
  expect(store.getState().playback).toEqual(frozen);
  expect(lidarReads() - failures.length).toBe(beforeApplyReads);
  fireEvent.click(pause);
  expect(store.getState().playback).toEqual({ ...frozen, playing: false });
  setFault(0);
  publish(4);
  await waitFor(() =>
    expect(
      client.getQueryData<{ headers: Headers }>(lidar)?.headers.get("ETag"),
    ).toBe('"4"'),
  );
  expect(screen.getByTestId("scene")).toBe(scene);
  expect(RevisionStream.current).toBe(stream);
  expect(RevisionStream.count).toBe(1);
  expect(store.getState().playback).toEqual({ ...frozen, playing: false });
  expect(screen.queryByRole("button", { name: "Pause" })).toBeNull();
});

it.each([503, 403])(
  "does not grant authority through Apply publication after a cold HTTP %i",
  async (status) => {
    const { client, lidarReads, setFault, publishAppliedRevision } = mount({
      cold: true,
      status,
    });
    expect(await screen.findByText(`Read failed: ${status}`)).toBeTruthy();
    expect(RevisionStream.count).toBe(0);
    const lidar = key("lidar");
    const before = lidarReads();
    setFault(503);
    await act(async () => {
      await publishAppliedRevision(2);
    });
    await waitFor(() => {
      expect(client.getQueryState(lidar)).toMatchObject({
        status: "error",
        fetchStatus: "idle",
        fetchFailureCount: 2,
        error: { status: 503 },
      });
    });
    expect(
      client.getQueryData<{ headers: Headers }>(lidar)?.headers.get("ETag"),
    ).toBe('"2"');
    expect(screen.queryByTestId("scene")).toBeNull();
    expect(RevisionStream.count).toBe(0);
    expect(lidarReads()).toBe(before + 2);
  },
);

it.each([
  ["transition to guest", { kind: "transition" }, { kind: "guest" }],
  [
    "transition to editor",
    { kind: "transition" },
    { kind: "editor", sessionId: "B" },
  ],
  ["bootstrap", { kind: "bootstrap", attempt: Symbol() }, { kind: "guest" }],
  ["failed discovery", { kind: "failed" }, { kind: "editor", sessionId: "B" }],
  ["unconfirmed session", { kind: "unconfirmed" }, { kind: "guest" }],
] satisfies [string, EditorSettingsAuth, EditorSettingsAuth][])(
  "keeps a cache-only Apply publish out of the workspace during %s",
  async (_phase, unsettled, settled) => {
    const {
      client,
      lidarReads,
      holdPositiveLidar,
      publishAppliedRevision,
      setFault,
    } = mount({ cold: true });
    const lidar = key("lidar");
    expect(await screen.findByText("Read failed: 503")).toBeTruthy();
    expect(client.getQueryState(lidar)?.fetchFailureCount).toBe(2);
    act(() => setSessionScope(unsettled));
    const readsBeforePublication = lidarReads();
    await act(async () => {
      await publishAppliedRevision(2);
      // Flush the actual QueryObserver notification before settling auth.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(client.getQueryState<{ headers: Headers }>(lidar)).toMatchObject({
      status: "success",
      fetchStatus: "idle",
      data: { status: 200 },
    });
    expect(
      client.getQueryData<{ headers: Headers }>(lidar)?.headers.get("ETag"),
    ).toBe('"2"');
    expect(lidarReads()).toBe(readsBeforePublication);
    expect(
      screen.queryByTestId("scene"),
      "an Apply cache write during unsettled auth must not open the scene",
    ).toBeNull();
    expect(RevisionStream.count).toBe(0);

    const held = Promise.withResolvers<void>();
    holdPositiveLidar(held.promise);
    setFault(0);
    try {
      act(() => setSessionScope(settled));
      await waitFor(() =>
        expect(lidarReads()).toBe(readsBeforePublication + 1),
      );
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
      expect(screen.queryByTestId("scene")).toBeNull();
      expect(RevisionStream.count).toBe(0);
    } finally {
      await act(async () => held.resolve());
    }
    expect(await screen.findByTestId("scene")).toBeTruthy();
    expect(lidarReads()).toBe(readsBeforePublication + 1);
    expect(RevisionStream.count).toBe(1);
    expect(RevisionStream.current?.readyState).toBe(1);
  },
);

it("does not inherit a prior accepted read after a batched A -> B -> A editor session boundary", async () => {
  setSessionScope({ kind: "editor", sessionId: "A" });
  const { client, lidarReads, holdPositiveLidar, publishAppliedRevision } =
    mount();
  await screen.findByTestId("scene");
  const previous = RevisionStream.current!;
  const held = Promise.withResolvers<void>();
  holdPositiveLidar(held.promise);
  const before = lidarReads();
  try {
    await act(async () => {
      setSessionScope({ kind: "transition" });
      setSessionScope({ kind: "editor", sessionId: "B" });
      setSessionScope({ kind: "transition" });
      await publishAppliedRevision(2);
      setSessionScope({ kind: "editor", sessionId: "A" });
    });
    await waitFor(() => expect(lidarReads()).toBe(before + 1));
    expect(screen.queryByTestId("scene")).toBeNull();
    expect(previous.readyState).toBe(RevisionStream.CLOSED);
    expect(RevisionStream.count).toBe(1);
  } finally {
    await act(async () => held.resolve());
  }
  expect(await screen.findByTestId("scene")).toBeTruthy();
  expect(client.getQueryState(key("lidar"))?.fetchStatus).toBe("idle");
  expect(lidarReads()).toBe(before + 1);
  expect(RevisionStream.count).toBe(2);
  expect(RevisionStream.current?.readyState).toBe(1);
});

it("keeps public legacy startup working after a direct cold 200 before session discovery settles", async () => {
  setSessionScope({ kind: "failed" });
  const { lidarReads } = mount();
  expect(await screen.findByTestId("scene")).toBeTruthy();
  expect(lidarReads()).toBe(1);
  expect(RevisionStream.count).toBe(1);
  expect(RevisionStream.current?.readyState).toBe(1);
});

it.each([true, false])(
  "qualifies the in-flight legacy startup read after discovery failure only for the original attempt (%s)",
  async (sameAttempt) => {
    const attempt = Symbol();
    setSessionScope({ kind: "bootstrap", attempt });
    const original = Promise.withResolvers<void>();
    const { client, lidarReads, holdPositiveLidar } = mount({
      initialLidarGate: original.promise,
    });
    const lidar = key("lidar");
    expect(lidarReads()).toBe(1);
    if (!sameAttempt) act(() => setSessionScope({ kind: "transition" }));
    act(() =>
      setSessionScope({
        kind: "failed",
        attempt: sameAttempt ? attempt : Symbol(),
      }),
    );
    await act(async () => {
      original.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() =>
      expect(client.getQueryState(lidar)?.fetchStatus).toBe("idle"),
    );
    if (sameAttempt) {
      expect(await screen.findByTestId("scene")).toBeTruthy();
      expect(lidarReads()).toBe(1);
    } else {
      expect(screen.queryByTestId("scene")).toBeNull();
      expect(RevisionStream.count).toBe(0);
      expect(lidarReads()).toBe(1);
      const current = Promise.withResolvers<void>();
      holdPositiveLidar(current.promise);
      try {
        act(() => setSessionScope({ kind: "guest" }));
        await waitFor(() => expect(lidarReads()).toBe(2));
        expect(screen.queryByTestId("scene")).toBeNull();
        expect(RevisionStream.count).toBe(0);
      } finally {
        await act(async () => current.resolve());
      }
      expect(await screen.findByTestId("scene")).toBeTruthy();
      expect(lidarReads()).toBe(2);
    }
    expect(RevisionStream.count).toBe(1);
    expect(RevisionStream.current?.readyState).toBe(1);
  },
);

it.each([
  ["reconnect", { kind: "failed" }, { kind: "guest" }],
  ["focus", { kind: "unconfirmed" }, { kind: "editor", sessionId: "B" }],
  ["explicit refetch", { kind: "failed" }, { kind: "editor", sessionId: "B" }],
  ["reconnect", { kind: "transition" }, { kind: "guest" }],
] satisfies [string, EditorSettingsAuth, EditorSettingsAuth][])(
  "does not let %s after cold 503 and Apply confer workspace access in %o",
  async (trigger, unsettled, settled) => {
    setSessionScope({ kind: "bootstrap", attempt: Symbol() });
    const {
      client,
      lidarReads,
      setFault,
      holdPositiveLidar,
      publishAppliedRevision,
    } = mount({ cold: true, lidarFocusRevalidation: trigger === "focus" });
    const lidar = { queryKey: key("lidar"), exact: true };
    expect(await screen.findByText("Read failed: 503")).toBeTruthy();
    expect(client.getQueryState(lidar.queryKey)).toMatchObject({
      status: "error",
      fetchStatus: "idle",
      fetchFailureCount: 2,
    });
    act(() => setSessionScope(unsettled));
    const readCount = lidarReads();
    await act(async () => {
      await publishAppliedRevision(2);
      await client.invalidateQueries({ ...lidar, refetchType: "none" });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const applied = client.getQueryState(lidar.queryKey)!;
    expect(applied).toMatchObject({
      status: "success",
      fetchStatus: "idle",
      isInvalidated: true,
      data: { status: 200, data: { lidar_keyframe: null } },
    });
    expect(lidarReads()).toBe(readCount);
    expect(RevisionStream.count).toBe(0);

    const late = Promise.withResolvers<void>();
    holdPositiveLidar(late.promise);
    setFault(0);
    try {
      act(() => {
        if (trigger === "reconnect") {
          onlineManager.setOnline(false);
          onlineManager.setOnline(true);
        } else if (trigger === "focus") {
          focusManager.setFocused(false);
          focusManager.setFocused(true);
        } else {
          void client.refetchQueries(lidar);
        }
      });
      await waitFor(() => expect(lidarReads()).toBe(readCount + 1));
      expect(client.getQueryState(lidar.queryKey)?.fetchStatus).toBe(
        "fetching",
      );
      expect(RevisionStream.count).toBe(0);
    } finally {
      await act(async () => {
        late.resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    expect(client.getQueryState(lidar.queryKey)).toMatchObject({
      status: "success",
      fetchStatus: "idle",
      isInvalidated: false,
      dataUpdateCount: applied.dataUpdateCount + 1,
    });
    // Let the cache notification reach React before checking for an early stream.
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(lidarReads()).toBe(readCount + 1);
    expect(
      RevisionStream.count,
      "the unsettled refetch must never open SSE",
    ).toBe(0);
    expect(screen.queryByTestId("scene")).toBeNull();

    const current = Promise.withResolvers<void>();
    holdPositiveLidar(current.promise);
    try {
      act(() => setSessionScope(settled));
      await waitFor(() => expect(lidarReads()).toBe(readCount + 2));
      expect(screen.queryByTestId("scene")).toBeNull();
      expect(RevisionStream.count).toBe(0);
    } finally {
      await act(async () => current.resolve());
    }
    expect(await screen.findByTestId("scene")).toBeTruthy();
    expect(lidarReads()).toBe(readCount + 2);
    expect(RevisionStream.count).toBe(1);
    expect(RevisionStream.current?.readyState).toBe(1);
  },
);

it("keeps retries in the original cold LiDAR read, including explicit null", async () => {
  const attempt = Symbol();
  setSessionScope({ kind: "bootstrap", attempt });
  const held = Promise.withResolvers<void>();
  const { client, lidarReads, failures } = mount({
    cold: true,
    initialLidarRetry: 0,
    initialLidarGate: held.promise,
    initialLidarEmpty: true,
  });
  const lidar = { queryKey: key("lidar"), exact: true };
  try {
    expect(lidarReads()).toBe(1);
    const owner = client.getQueryCache().find(lidar)!;
    const original = owner.promise;
    expect(original).toBeDefined();
    act(() => {
      onlineManager.setOnline(false);
      setSessionScope({ kind: "failed", attempt });
    });
    await waitFor(() =>
      expect(owner.state).toMatchObject({
        fetchStatus: "paused",
        fetchFailureCount: 1,
      }),
    );
    expect(lidarReads()).toBe(1);
    act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(lidarReads()).toBe(2));
    expect(owner.promise).toBe(original);
    expect(failures).toEqual([lidar.queryKey[0]]);
    // Explicit refetch joins this uncached in-flight retry, not a new GET.
    act(() => {
      void client.refetchQueries(lidar);
    });
    expect(lidarReads()).toBe(2);
    expect(RevisionStream.count).toBe(0);
  } finally {
    await act(async () => held.resolve());
  }
  expect(await screen.findByTestId("scene")).toBeTruthy();
  expect(client.getQueryData(lidar.queryKey)).toMatchObject({
    status: 200,
    data: { lidar_keyframe: null },
  });
  expect(lidarReads()).toBe(2);
  expect(RevisionStream.count).toBe(1);
  expect(screen.queryByRole("button", { name: "Play" })).toBeNull();
});

it("keeps a standalone cold-error refetch closed but admits a genuinely new empty query owner", async () => {
  setSessionScope({ kind: "failed" });
  const { client, lidarReads, setFault, evictLidarAndRemount } = mount({
    cold: true,
    initialLidarEmpty: true,
  });
  const lidar = { queryKey: key("lidar"), exact: true };
  expect(await screen.findByText("Read failed: 503")).toBeTruthy();
  const old = client.getQueryCache().find(lidar)!;
  const before = lidarReads();
  setFault(0);
  await act(async () => {
    await client.refetchQueries(lidar);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(lidarReads()).toBe(before + 1);
  expect(RevisionStream.count).toBe(0);
  expect(screen.queryByTestId("scene")).toBeNull();

  // Resetting cache state doesn't turn the same query into its initial read.
  await act(async () => {
    await client.resetQueries(lidar);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(client.getQueryCache().find(lidar)).toBe(old);
  expect(lidarReads()).toBe(before + 2);
  expect(RevisionStream.count).toBe(0);

  evictLidarAndRemount();
  expect(client.getQueryCache().find(lidar)).not.toBe(old);
  expect(await screen.findByTestId("scene")).toBeTruthy();
  expect(lidarReads()).toBe(before + 3);
  expect(RevisionStream.count).toBe(1);
});

it("keeps genuinely cold public startup through Strict Mode's abandoned rehearsal read", async () => {
  setSessionScope({ kind: "failed" });
  const held = Promise.withResolvers<void>();
  const { lidarReads } = mount({
    strict: true,
    initialLidarGate: held.promise,
  });
  expect(lidarReads()).toBe(2);
  expect(RevisionStream.count).toBe(0);
  await act(async () => held.resolve());
  expect(await screen.findByTestId("scene")).toBeTruthy();
  expect(lidarReads()).toBe(2);
  expect(RevisionStream.current?.readyState).toBe(1);
});

it.each([
  "own failure",
  "unconfirmed",
  "replaced failure",
  "transition",
  "cancelled",
] as const)(
  "checks the initiating auth attempt of an initially paused LiDAR read: %s",
  async (change) => {
    const attempt = Symbol("A");
    setSessionScope({ kind: "bootstrap", attempt });
    focusManager.setFocused(true);
    onlineManager.setOnline(false);
    const initial = Promise.withResolvers<void>();
    const { client, lidarReads, holdPositiveLidar } = mount({
      initialLidarGate: initial.promise,
      initialLidarEmpty: true,
    });
    const lidar = { queryKey: key("lidar"), exact: true };
    const owner = client.getQueryCache().find(lidar)!;
    const queued = owner.promise;
    expect(queued).toBeDefined();
    expect(owner.options.networkMode ?? "online").toBe("online");
    expect(owner.state).toMatchObject({
      status: "pending",
      fetchStatus: "paused",
      fetchFailureCount: 0,
    });
    expect(lidarReads()).toBe(0);
    expect(RevisionStream.count).toBe(0);

    if (change === "cancelled") {
      await act(async () => client.cancelQueries(lidar));
      await expect(queued).rejects.toBeInstanceOf(CancelledError);
      expect(owner.state.fetchStatus).toBe("idle");
    }
    if (change === "transition") {
      act(() => setSessionScope({ kind: "transition" }));
    }
    act(() => {
      setSessionScope(
        change === "own failure"
          ? { kind: "failed", attempt }
          : change === "unconfirmed"
            ? { kind: "unconfirmed" }
            : { kind: "failed", attempt: Symbol("B") },
      );
    });
    expect(lidarReads()).toBe(0);
    if (change !== "cancelled") {
      expect(owner.promise).toBe(queued);
      expect(owner.state.fetchStatus).toBe("paused");
    }

    try {
      if (change === "transition") focusManager.setFocused(false);
      await act(async () => onlineManager.setOnline(true));
      if (change === "transition") {
        expect(owner.state.fetchStatus).toBe("paused");
        expect(lidarReads()).toBe(0);
        act(() => focusManager.setFocused(true));
      }
      await waitFor(() => expect(lidarReads()).toBe(1));
      expect(owner.state.fetchStatus).toBe("fetching");
      if (change === "cancelled") expect(owner.promise).not.toBe(queued);
      else expect(owner.promise).toBe(queued);
      expect(screen.queryByTestId("scene")).toBeNull();
      expect(RevisionStream.count).toBe(0);
    } finally {
      await act(async () => initial.resolve());
    }
    await waitFor(() =>
      expect(owner.state).toMatchObject({
        status: "success",
        fetchStatus: "idle",
        dataUpdateCount: 1,
        data: { status: 200, data: { lidar_keyframe: null } },
      }),
    );
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(lidarReads()).toBe(1);

    if (change !== "own failure") {
      expect(
        RevisionStream.count,
        "the former paused cycle must not open SSE",
      ).toBe(0);
      expect(screen.queryByTestId("scene")).toBeNull();
      const current = Promise.withResolvers<void>();
      holdPositiveLidar(current.promise);
      try {
        act(() => setSessionScope({ kind: "editor", sessionId: "current" }));
        await waitFor(() => expect(lidarReads()).toBe(2));
        expect(owner.promise).not.toBe(queued);
        expect(screen.queryByTestId("scene")).toBeNull();
        expect(RevisionStream.count).toBe(0);
      } finally {
        await act(async () => current.resolve());
      }
    }
    expect(await screen.findByTestId("scene")).toBeTruthy();
    expect(lidarReads()).toBe(change === "own failure" ? 1 : 2);
    expect(RevisionStream.count).toBe(1);
    expect(RevisionStream.current?.readyState).toBe(1);
  },
);
