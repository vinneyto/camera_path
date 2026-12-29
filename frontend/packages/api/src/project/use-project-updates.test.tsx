// @vitest-environment happy-dom
import { ResourceScopeProvider } from "@camera-path/store";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PropsWithChildren } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  getGetPublicCommentThreadQueryKey,
  getListAreaMeasurementsQueryKey,
  getListSceneTextLabelsQueryKey,
  getListDistanceMeasurementsQueryKey,
  getListSceneObjectsQueryKey,
  useListAreaMeasurements,
  useListSceneTextLabels,
  useListDistanceMeasurements,
} from "../client/generated/client";
import { forgetProjectRevision } from "../client/orval-fetch";
import { useCommentThread } from "../resources/use-comment-thread";
import { useLidarTimelineResource } from "../resources/use-lidar-timeline-resource";
import { projectKeys } from "./project-keys";
import { useProjectUpdates } from "./use-project-updates";

vi.mock("../identity/auth-provider", () => {
  const guest = { kind: "guest" } as const;
  const session = { read: () => guest, subscribe: () => () => {} };
  return { useAuth: () => ({ editorSettingsAuth: session }) };
});

class ProjectEventSource extends EventTarget {
  static readonly CLOSED = 2;
  static latest: ProjectEventSource;
  readyState = 1;
  onerror?: () => void;

  constructor(readonly url: string) {
    super();
    ProjectEventSource.latest = this;
  }

  close() {
    this.readyState = ProjectEventSource.CLOSED;
  }

  revision(revision: number) {
    this.dispatchEvent(
      new MessageEvent("project-revision", {
        data: JSON.stringify({ revision }),
      }),
    );
  }
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("refreshes scene queries only when a reconnect advances the loaded revision", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", ProjectEventSource);
  const client = new QueryClient();
  const id = "project";
  const expected = [
    projectKeys.detail(id),
    getListSceneObjectsQueryKey(id),
    projectKeys.commentPins(id),
    getListDistanceMeasurementsQueryKey(id),
    getListAreaMeasurementsQueryKey(id),
    getListSceneTextLabelsQueryKey(id),
    projectKeys.anchors(id),
    projectKeys.scenePoints(id),
    projectKeys.segments(id),
    projectKeys.trajectory(id),
    projectKeys.lidar(id),
  ];
  for (const key of expected) {
    client.setQueryData(key, { headers: new Headers({ ETag: '"4"' }) });
  }
  const invalidate = vi.spyOn(client, "invalidateQueries");
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { unmount } = renderHook(() => useProjectUpdates(id, true), {
    wrapper,
  });
  const initial = ProjectEventSource.latest;
  initial.revision(4);
  initial.revision(3);
  expect(invalidate).not.toHaveBeenCalled();

  initial.close();
  initial.onerror?.();
  act(() => vi.advanceTimersByTime(5000));
  const second = ProjectEventSource.latest;
  expect(second).not.toBe(initial);
  expect(second.url).toBe("/api/v1/projects/project/events");
  second.revision(4);
  expect(invalidate).not.toHaveBeenCalled();

  second.close();
  second.onerror?.();
  act(() => vi.advanceTimersByTime(5000));
  const third = ProjectEventSource.latest;
  third.revision(6);
  third.revision(6);
  third.revision(5);
  const invalidated = invalidate.mock.calls.map(
    ([filters]) => filters?.queryKey,
  );
  expect(invalidated).toHaveLength(expected.length);
  expect(invalidated).toEqual(expect.arrayContaining(expected));

  unmount();
  expect(third.readyState).toBe(ProjectEventSource.CLOSED);
  client.clear();
});

it.each([
  [
    "distance-measurements",
    getListDistanceMeasurementsQueryKey,
    useListDistanceMeasurements,
  ],
  [
    "area-measurements",
    getListAreaMeasurementsQueryKey,
    useListAreaMeasurements,
  ],
  ["scene-text-labels", getListSceneTextLabelsQueryKey, useListSceneTextLabels],
] as const)(
  "catches up a delayed %s list for only the stream's project",
  async (resource, getKey, useResource) => {
    const useList: (projectId: string) => { data?: { headers: Headers } } =
      useResource;
    vi.stubGlobal("EventSource", ProjectEventSource);
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity } },
    });
    const id = "measured-project";
    const other = "unrelated-project";
    const response = (revision: number) =>
      Response.json([], { headers: { ETag: `"${revision}"` } });
    const first = Promise.withResolvers<Response>();
    const fetch = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockImplementation(() => Promise.resolve(response(5)));
    vi.stubGlobal("fetch", fetch);
    // Current project metadata does not prove the delayed measurement GET caught up.
    client.setQueryData(projectKeys.detail(id), {
      headers: new Headers({ ETag: '"5"' }),
    });
    const otherKey = getKey(other);
    client.setQueryData(otherKey, {
      data: [],
      headers: new Headers({ ETag: '"2"' }),
    });
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const { result, unmount } = renderHook(
      () => {
        useProjectUpdates(id, true);
        useList(other);
        return useList(id);
      },
      { wrapper },
    );
    try {
      expect(fetch).toHaveBeenCalledTimes(1);
      act(() => ProjectEventSource.latest.revision(5));
      await act(async () => first.resolve(response(4)));
      await waitFor(() =>
        expect(result.current.data?.headers.get("ETag")).toBe('"5"'),
      );
      act(() => ProjectEventSource.latest.revision(5));
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        `/api/v1/projects/${id}/${resource}`,
        `/api/v1/projects/${id}/${resource}`,
      ]);
      expect(client.getQueryState(otherKey)?.isInvalidated).toBe(false);
    } finally {
      unmount();
      client.clear();
      forgetProjectRevision(id);
    }
  },
);

it.each([
  { scene: "uncached", firstRevision: 4, secondRevision: 5, reads: 2 },
  { scene: "current", firstRevision: 4, secondRevision: 5, reads: 2 },
  { scene: "current", firstRevision: 5, secondRevision: 5, reads: 1 },
  { scene: "current", firstRevision: 4, secondRevision: 4, reads: 2 },
  {
    scene: "current",
    firstRevision: 4,
    secondRevision: 5,
    reads: 2,
    publicThread: true,
  },
])(
  "makes $reads thread reads for revisions $firstRevision/$secondRevision ($scene scene queries, signed-out $publicThread)",
  async ({ scene, firstRevision, secondRevision, reads, publicThread }) => {
    vi.stubGlobal("EventSource", ProjectEventSource);
    const client = new QueryClient();
    const id = "thread-project";
    const key = publicThread
      ? getGetPublicCommentThreadQueryKey(id, "pin")
      : projectKeys.commentThread(id, "pin");
    const response = (revision: number) =>
      Response.json(
        { messages: [`revision ${revision}`] },
        {
          headers: { ETag: `"${revision}"` },
        },
      );
    const first = Promise.withResolvers<Response>();
    const fetch = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(response(secondRevision))
      .mockImplementation(() => Promise.resolve(response(5)));
    vi.stubGlobal("fetch", fetch);
    if (scene === "current") {
      client.setQueryData(projectKeys.detail(id), {
        headers: new Headers({ ETag: '"5"' }),
      });
    }
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={client}>
        <ResourceScopeProvider projectId={id}>{children}</ResourceScopeProvider>
      </QueryClientProvider>
    );
    const { result, unmount } = renderHook(
      () => {
        useProjectUpdates(id, true);
        return useCommentThread("pin", !publicThread);
      },
      { wrapper },
    );
    try {
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(client.getQueryData(key)).toBeUndefined();
      act(() => ProjectEventSource.latest.revision(5));
      await act(async () => first.resolve(response(firstRevision)));

      await waitFor(() => {
        expect(fetch).toHaveBeenCalledTimes(reads);
        expect(result.current.fetchStatus).toBe("idle");
        expect(result.current.data?.headers.get("ETag")).toBe(
          `"${reads === 1 ? firstRevision : secondRevision}"`,
        );
      });
      expect(fetch.mock.calls.map(([url]) => url)).toEqual(
        Array(reads).fill(key[0]),
      );
    } finally {
      unmount();
      client.clear();
      forgetProjectRevision(id);
    }
  },
);

it.each([
  { first: 4, followUp: 5, reads: 2, final: '"5"' },
  { first: 5, followUp: 5, reads: 1, final: '"5"' },
  { first: 4, followUp: 4, reads: 2, final: '"4"' },
  { first: 4, followUp: 503, reads: 2, final: '"4"' },
])(
  "bounds LiDAR catch-up to $reads reads for $first then $followUp",
  async ({ first, followUp, reads, final }) => {
    vi.stubGlobal("EventSource", ProjectEventSource);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const id = "lidar-project";
    const key = projectKeys.lidar(id);
    const other = projectKeys.lidar("other-project");
    const nullLidar = { lidar_keyframe: null };
    const body = Promise.withResolvers<typeof nullLidar>();
    const response = (revision: number) =>
      Response.json(nullLidar, { headers: { ETag: `"${revision}"` } });
    const held = response(first);
    const consumeBody = vi.spyOn(held, "json").mockReturnValue(body.promise);
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(held)
      .mockImplementation(async () =>
        followUp === 503
          ? Response.json({ detail: "unavailable" }, { status: 503 })
          : response(followUp),
      );
    vi.stubGlobal("fetch", fetch);
    client.setQueryData(projectKeys.detail(id), {
      headers: new Headers({ ETag: '"5"' }),
    });
    client.setQueryData(other, {
      data: nullLidar,
      headers: new Headers({ ETag: '"2"' }),
    });
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const { result, unmount } = renderHook(
      () => {
        useProjectUpdates(id, true);
        return useLidarTimelineResource(id);
      },
      { wrapper },
    );
    try {
      await waitFor(() => expect(consumeBody).toHaveBeenCalledOnce());
      expect(client.getQueryData(key)).toBeUndefined();
      act(() => ProjectEventSource.latest.revision(5));
      expect(fetch).toHaveBeenCalledOnce();
      await act(async () => body.resolve(nullLidar));
      await waitFor(() => {
        expect(fetch).toHaveBeenCalledTimes(reads);
        expect(result.current.fetchStatus).toBe("idle");
        expect(result.current.data?.headers.get("ETag")).toBe(final);
      });
      await act(async () => {
        ProjectEventSource.latest.revision(5);
        ProjectEventSource.latest.revision(4);
        ProjectEventSource.latest.revision(5);
      });
      expect(fetch.mock.calls.map(([url]) => url)).toEqual(
        Array(reads).fill(key[0]),
      );
      expect(client.getQueryState(other)?.isInvalidated).toBe(false);
      if (followUp === 503) {
        fetch.mockResolvedValueOnce(response(5));
        act(() => {
          const stream = ProjectEventSource.latest;
          stream.dispatchEvent(new Event("open"));
          stream.revision(5);
        });
        await waitFor(() =>
          expect(result.current.data?.headers.get("ETag")).toBe('"5"'),
        );
        expect(fetch).toHaveBeenCalledTimes(reads + 1);
      }
    } finally {
      unmount();
      client.clear();
      forgetProjectRevision(id);
    }
  },
);

it("does not refresh an old project's thread after switching streams", async () => {
  vi.stubGlobal("EventSource", ProjectEventSource);
  const client = new QueryClient();
  const id = "old-project";
  const first = Promise.withResolvers<Response>();
  const fetch = vi.fn().mockReturnValue(first.promise);
  vi.stubGlobal("fetch", fetch);
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={client}>
      <ResourceScopeProvider projectId={id}>{children}</ResourceScopeProvider>
    </QueryClientProvider>
  );
  // Keep the thread observed while switching the SSE project, so an effect
  // without a cleanup guard could still start a follow-up fetch.
  const { result, rerender, unmount } = renderHook(
    ({ streamId }) => {
      useProjectUpdates(streamId, true);
      return useCommentThread("pin", true);
    },
    { wrapper, initialProps: { streamId: id } },
  );
  try {
    expect(fetch).toHaveBeenCalledTimes(1);
    const old = ProjectEventSource.latest;
    act(() => old.revision(5));
    rerender({ streamId: "new-project" });
    expect(old.readyState).toBe(ProjectEventSource.CLOSED);
    expect(ProjectEventSource.latest.url).toBe(
      "/api/v1/projects/new-project/events",
    );
    await act(async () => {
      first.resolve(
        Response.json({ messages: [] }, { headers: { ETag: '"4"' } }),
      );
    });
    await waitFor(() => expect(result.current.fetchStatus).toBe("idle"));
    await act(async () => old.revision(6));
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    unmount();
    client.clear();
    forgetProjectRevision(id);
  }
});
