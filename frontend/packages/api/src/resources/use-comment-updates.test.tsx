// @vitest-environment happy-dom
// @vitest-environment-options {"url":"https://scene.camerapath.dev"}
import { ResourceScopeProvider } from "@camera-path/store";
import type { CommentThread, SessionResponse } from "@camera-path/types/api";
import { act, cleanup, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PropsWithChildren } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { getCommentThreadResponseSuccess } from "../client/generated/client";
import { AuthProvider } from "../identity/auth-provider";
import { editorSessionQueryKey } from "../identity/editor-session-query-key";
import { projectKeys } from "../project/project-keys";
import { useCommentThread } from "./use-comment-thread";
import { useCommentUpdates } from "./use-comment-updates";

const origin = "https://scene.camerapath.dev";
const projectId = "project-a";
const session: SessionResponse = {
  username: "editor",
  user_id: "editor-id",
  session_id: "00000000-0000-4000-8000-000000000001",
};
const clients: QueryClient[] = [];

class TestSocket {
  static opened: TestSocket[] = [];
  onopen?: () => void;
  onclose?: (event: { code: number }) => void;
  onmessage?: (event: { data: unknown }) => void;
  close = vi.fn();
  send = vi.fn();

  constructor(readonly url: string) {
    TestSocket.opened.push(this);
  }
}

function setup(initialSession: SessionResponse | null = session) {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  clients.push(client);
  client.setQueryData(editorSessionQueryKey, initialSession);
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={client}>
      <AuthProvider>
        <ResourceScopeProvider projectId={projectId}>
          {children}
        </ResourceScopeProvider>
      </AuthProvider>
    </QueryClientProvider>
  );
  return { client, wrapper };
}

function snapshot(...ids: string[]): CommentThread {
  return {
    pin: {
      id: "thread-a",
      position: [0, 0, 0],
      text: "first",
      status: "not_in_progress",
      scene_object_id: null,
    },
    messages: ids.map((id) => ({
      id,
      text: id,
      author_id: session.user_id,
      attachments: [],
      created_at: null,
      edited_at: null,
      is_solution: false,
    })),
  };
}

beforeEach(() => {
  TestSocket.opened = [];
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", TestSocket);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(session)),
  );
});

afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("uses #355 REST keys, reconciles the writer echo, and catches up on reconnect", async () => {
  const { client, wrapper } = setup();
  const thread = projectKeys.commentThread(projectId, "thread-a");
  const neighbor = projectKeys.commentThread(projectId, "thread-b");
  const foreign = projectKeys.commentThread("project-b", "thread-a");
  const pins = projectKeys.commentPins(projectId);
  const scene = projectKeys.detail(projectId);
  client.setQueryDefaults(neighbor, {
    meta: { commentThreadProjectId: projectId },
  });
  client.setQueryDefaults(foreign, {
    meta: { commentThreadProjectId: "project-b" },
  });
  for (const key of [pins, scene, foreign, neighbor])
    client.setQueryData(key, "unchanged");

  const cold = Promise.withResolvers<Response>();
  let rest = snapshot("first");
  const readThread = vi.fn(async (path: string, init?: RequestInit) => {
    expect(path).toBe(
      `/api/v1/projects/${projectId}/comment-pins/thread-a/thread`,
    );
    expect(init?.method).toBe("GET");
    return Response.json(rest);
  });
  readThread.mockReturnValueOnce(cold.promise);
  vi.stubGlobal("fetch", readThread);
  const { rerender, unmount } = renderHook(
    () => {
      useCommentThread("thread-a", true);
      useCommentUpdates(projectId, origin);
    },
    { wrapper },
  );
  rerender();
  expect(TestSocket.opened).toHaveLength(1);
  const [first] = TestSocket.opened;
  expect(first.url).toBe(
    `wss://scene.camerapath.dev/api/v1/projects/${projectId}/comment-events`,
  );
  expect(readThread).toHaveBeenCalledTimes(1);
  await act(async () => first.onopen?.());
  expect(readThread).toHaveBeenCalledTimes(2);
  expect(readThread.mock.calls[0][1]?.signal?.aborted).toBe(true);
  await act(async () =>
    cold.resolve(Response.json(snapshot("stale snapshot"))),
  );
  const cached = () =>
    client.getQueryData<getCommentThreadResponseSuccess>(thread)?.data;
  expect(cached()).toEqual(rest);
  expect(client.getQueryState(neighbor)?.isInvalidated).toBe(true);
  expect(client.getQueryState(foreign)?.isInvalidated).toBe(false);
  client.setQueryData(neighbor, "unchanged");

  const event = {
    entity: "message",
    action: "created",
    project_id: projectId,
    comment_id: "thread-a",
    message_id: "reply",
  };
  await act(async () => {
    first.onmessage?.({ data: "bad JSON" });
    first.onmessage?.({
      data: JSON.stringify({ ...event, project_id: "project-b" }),
    });
    first.onmessage?.({
      data: JSON.stringify({ ...event, message_id: undefined }),
    });
    first.onmessage?.({
      data: JSON.stringify({ ...event, entity: "comment" }),
    });
    first.onmessage?.({
      data: JSON.stringify({ ...event, text: "not an ID" }),
    });
  });
  expect(readThread).toHaveBeenCalledTimes(2);

  // Simulate the writer's existing cache update from the 201 REST receipt.
  rest = snapshot("first", "reply");
  client.setQueryData<getCommentThreadResponseSuccess>(thread, {
    data: rest,
    headers: new Headers(),
    status: 200,
  });
  await act(async () => first.onmessage?.({ data: JSON.stringify(event) }));
  expect(readThread).toHaveBeenCalledTimes(3);
  expect(cached()?.messages.map(({ id }) => id)).toEqual(["first", "reply"]);
  expect(client.getQueryState(pins)?.isInvalidated).toBe(true);
  for (const key of [scene, foreign, neighbor])
    expect(client.getQueryState(key)?.isInvalidated).toBe(false);

  first.onclose?.({ code: 1006 });
  await act(async () => vi.advanceTimersByTime(1000));
  expect(TestSocket.opened).toHaveLength(2);
  const second = TestSocket.opened[1];
  rest = snapshot("first", "missed during disconnect");
  await act(async () => second.onopen?.());
  expect(cached()).toEqual(rest);
  expect(client.getQueryState(neighbor)?.isInvalidated).toBe(true);
  expect(client.getQueryState(foreign)?.isInvalidated).toBe(false);

  rest = { ...rest, pin: { ...rest.pin, status: "done" } };
  await act(async () =>
    second.onmessage?.({
      data: JSON.stringify({
        entity: "comment",
        action: "updated",
        project_id: projectId,
        comment_id: "thread-a",
      }),
    }),
  );
  expect(cached()?.pin.status).toBe("done");
  expect(first.send).not.toHaveBeenCalled();
  expect(second.send).not.toHaveBeenCalled();

  const lateMessage = second.onmessage;
  unmount();
  expect(second.close).toHaveBeenCalledOnce();
  expect(second.onclose).toBeNull();
  const reads = readThread.mock.calls.length;
  await act(async () => lateMessage?.({ data: JSON.stringify(event) }));
  expect(readThread).toHaveBeenCalledTimes(reads);
});

it("only opens for a matching authenticated scope and cancels retry on session loss", async () => {
  const { client, wrapper } = setup(null);
  const { rerender } = renderHook<
    void,
    { loaded: string | undefined; enabled: string | null }
  >(({ loaded, enabled }) => useCommentUpdates(loaded, enabled), {
    wrapper,
    initialProps: { loaded: projectId, enabled: origin },
  });
  expect(TestSocket.opened).toHaveLength(0);
  rerender({ loaded: undefined, enabled: origin });
  await act(async () => {
    client.setQueryData(editorSessionQueryKey, session);
    await vi.advanceTimersByTimeAsync(1);
  });
  rerender({ loaded: "project-b", enabled: origin });
  rerender({ loaded: projectId, enabled: null });
  rerender({ loaded: projectId, enabled: "https://www.camerapath.dev" });
  expect(TestSocket.opened).toHaveLength(0);
  rerender({ loaded: projectId, enabled: origin });
  expect(TestSocket.opened).toHaveLength(1);
  const [first] = TestSocket.opened;
  const privateKey = projectKeys.commentThread(projectId, "thread-a");
  client.setQueryDefaults(privateKey, {
    meta: { commentThreadProjectId: projectId },
  });
  client.setQueryData(privateKey, snapshot("old session"));
  await act(async () => {
    client.setQueryData(editorSessionQueryKey, {
      ...session,
      user_id: "replacement-id",
    });
    await vi.advanceTimersByTimeAsync(1);
  });
  rerender({ loaded: projectId, enabled: origin });
  expect(client.getQueryState(privateKey)).toBeUndefined();
  expect(first.close).toHaveBeenCalledOnce();
  expect(TestSocket.opened).toHaveLength(2);
  TestSocket.opened[1].onclose?.({ code: 1006 });
  await act(async () => {
    window.dispatchEvent(new Event("camera-path-auth-expired"));
    await vi.advanceTimersByTimeAsync(1);
  });
  rerender({ loaded: projectId, enabled: origin });
  await act(async () => vi.advanceTimersByTime(1000));
  expect(TestSocket.opened).toHaveLength(2);
});

it.each([1006, 1008])(
  "limits upgrade retry after close code %i",
  async (code) => {
    const { wrapper } = setup();
    renderHook(() => useCommentUpdates(projectId, origin), { wrapper });
    for (let attempt = 0; attempt < 8; attempt++) {
      TestSocket.opened.at(-1)?.onclose?.({ code });
      await act(async () => vi.advanceTimersByTime(30_000));
    }
    expect(TestSocket.opened).toHaveLength(code === 1008 ? 1 : 7);
  },
);
