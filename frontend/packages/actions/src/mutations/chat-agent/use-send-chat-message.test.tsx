// @vitest-environment happy-dom
import { readSelectedObjectId } from "@camera-path/store";
import {
  createEditorActions,
  EditorActionsProvider,
} from "@camera-path/actions";
import { rememberProjectRevision } from "@camera-path/api/client/orval-fetch";
import {
  createEditorStore,
  EditorStoreProvider,
  ResourceScopeProvider,
} from "@camera-path/store";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useSendChatMessage } from "./use-send-chat-message";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("reuses uploaded images on message retry and sends the captured selection", async () => {
  let prepared = 0;
  const payloads: unknown[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const response = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { "Content-Type": "application/json" },
        });
      if (url.endsWith("/chat/attachments")) {
        prepared++;
        return response(
          { id: "image", upload_url: "http://upload.test/image" },
          201,
        );
      }
      if (url === "http://upload.test/image")
        return new Response(null, { status: 204 });
      if (url.endsWith("/complete"))
        return response({
          id: "image",
          name: "chair.png",
          format: "png",
          url: "/image",
        });
      if (url.endsWith("/user-messages")) {
        payloads.push(JSON.parse(String(init?.body)));
        return payloads.length === 1
          ? response({ detail: "temporary failure" }, 503)
          : response({ id: "message" }, 201);
      }
      if (url.endsWith("/chat/messages"))
        return response({
          answer: "done",
          compiled: { position_segments: [] },
        });
      throw new Error(`Unexpected request: ${url}`);
    }),
  );
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
  });
  rememberProjectRevision("chat-test", 1);
  const { result } = renderHook(() => useSendChatMessage(), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>
        <ResourceScopeProvider projectId="chat-test">
          <EditorStoreProvider store={store}>
            <EditorActionsProvider actions={actions}>
              {children}
            </EditorActionsProvider>
          </EditorStoreProvider>
        </ResourceScopeProvider>
      </QueryClientProvider>
    ),
  });
  const accepted = vi.fn();
  const args = {
    id: "message",
    message: "replace it",
    selectedObjectId: "anchor:a",
    files: [new File(["x"], "chair.png", { type: "image/png" })],
    onAccepted: accepted,
  };
  await act(async () => {
    await expect(result.current.mutateAsync(args)).rejects.toThrow(
      "temporary failure",
    );
  });
  actions.selectObject({ id: "anchor:b" });
  await act(async () => {
    await result.current.mutateAsync(args);
  });
  expect(prepared).toBe(1);
  expect(payloads).toEqual(
    Array(2).fill({
      id: "message",
      message: "replace it",
      selected_object_id: "anchor:a",
      attachment_ids: ["image"],
    }),
  );
  expect(accepted).toHaveBeenCalledOnce();
  expect(readSelectedObjectId(store.getState())).toBe("anchor:b");
});

it("keeps the accepted chat message available for an explicit resume after review", async () => {
  const saved = Promise.withResolvers<Response>();
  const issued = Promise.withResolvers<void>();
  const save = vi.fn(() => {
    issued.resolve();
    return saved.promise;
  });
  const chat = vi.fn((body: unknown) =>
    Response.json({ body, compiled: { position_segments: [] } }),
  );
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      if (url.endsWith("/user-messages")) return save();
      if (url.endsWith("/chat/messages"))
        return chat(JSON.parse(String(init?.body)));
      throw new Error(`Unexpected request: ${url}`);
    }),
  );
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const client = new QueryClient();
  const pin = { kind: "comment", id: "pin-a" } as const;
  actions.connectSceneReview("chat-test", () => null);
  actions.selectDesktopComment(pin);
  rememberProjectRevision("chat-test", 1);
  const { result } = renderHook(() => useSendChatMessage("chat-test"), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>
        <EditorStoreProvider store={store}>
          <EditorActionsProvider actions={actions}>
            {children}
          </EditorActionsProvider>
        </EditorStoreProvider>
      </QueryClientProvider>
    ),
  });
  const onAccepted = vi.fn();
  const message = {
    id: "exact-id",
    message: "Original",
    selectedObjectId: "model",
    attachmentIds: ["file"],
    onAccepted,
  };
  const sending = result.current
    .mutateAsync(message)
    .catch((error: unknown) => error);
  await issued.promise;
  const review = actions.beginSceneReview("chat-test", "desktop", pin)!;
  await act(async () => {
    saved.resolve(Response.json({ id: message.id }, { status: 201 }));
    await sending;
  });
  expect(onAccepted).toHaveBeenCalledTimes(1);
  expect(result.current.hasPausedMessage).toBe(true);
  expect(chat).not.toHaveBeenCalled();
  act(() => actions.endSceneReview(review));
  expect(chat).not.toHaveBeenCalled();
  act(() => result.current.resumeSavedMessage());
  await waitFor(() =>
    expect(chat).toHaveBeenCalledExactlyOnceWith({
      id: "exact-id",
      message: "Original",
      selected_object_id: "model",
      attachment_ids: ["file"],
    }),
  );
  expect(save).toHaveBeenCalledTimes(1);
  expect(result.current.hasPausedMessage).toBe(false);
});

it.each(["unchanged", "comment", "changed-back", "already-comment"] as const)(
  "only auto-selects the trajectory when selection intent is unchanged: %s",
  async (scenario) => {
    const pending = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/user-messages"))
          return Response.json({ id: "message" }, { status: 201 });
        if (url.endsWith("/chat/messages")) {
          started.resolve();
          return pending.promise;
        }
        throw new Error(`Unexpected request: ${url}`);
      }),
    );
    const store = createEditorStore();
    const actions = createEditorActions(store);
    const client = new QueryClient({
      defaultOptions: { mutations: { retry: false } },
    });
    rememberProjectRevision("chat-test", 1);
    const { result } = renderHook(() => useSendChatMessage(), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>
          <ResourceScopeProvider projectId="chat-test">
            <EditorStoreProvider store={store}>
              <EditorActionsProvider actions={actions}>
                {children}
              </EditorActionsProvider>
            </EditorStoreProvider>
          </ResourceScopeProvider>
        </QueryClientProvider>
      ),
    });
    if (scenario === "already-comment")
      actions.selectSceneTarget({ target: { kind: "comment", id: "A" } });
    await act(async () => {
      const request = result.current.mutateAsync({
        id: "message",
        message: "Create a trajectory",
        onAccepted: vi.fn(),
      });
      await started.promise;
      if (scenario === "comment")
        actions.selectSceneTarget({ target: { kind: "comment", id: "A" } });
      if (scenario === "changed-back") {
        actions.selectObject({ id: "mesh" });
        actions.selectObject({ id: null });
      }
      pending.resolve(Response.json({ compiled: { position_segments: [{}] } }));
      await request;
    });
    expect(store.getState().sceneInteraction.selectedTarget).toEqual(
      scenario === "unchanged"
        ? { kind: "object", id: "trajectory" }
        : scenario === "changed-back"
          ? null
          : { kind: "comment", id: "A" },
    );
  },
);
