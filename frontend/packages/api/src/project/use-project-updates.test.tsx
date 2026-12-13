// @vitest-environment happy-dom
import { act, cleanup, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PropsWithChildren } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { getListSceneObjectsQueryKey } from "../client/generated/client";
import { projectKeys } from "./project-keys";
import { useProjectUpdates } from "./use-project-updates";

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
    projectKeys.anchors(id),
    projectKeys.scenePoints(id),
    projectKeys.segments(id),
    projectKeys.trajectory(id),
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
  expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual(
    expected,
  );

  unmount();
  expect(third.readyState).toBe(ProjectEventSource.CLOSED);
  client.clear();
});
