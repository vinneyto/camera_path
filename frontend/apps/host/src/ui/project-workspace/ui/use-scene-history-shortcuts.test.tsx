// @vitest-environment happy-dom
import { createEditorActions } from "@camera-path/actions";
import {
  forgetProjectRevision,
  getLatestObservedProjectRevision,
  rememberProjectRevision,
} from "@camera-path/api/client/orval-fetch";
import { SCENE_HISTORY_SESSION_HEADER } from "@camera-path/api/identity/scene-history-session";
import { createEditorStore, EditorStoreProvider } from "@camera-path/store";
import type { EditorState } from "@camera-path/store/editor-store";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SceneHistoryShortcuts } from "./scene-history-shortcuts";

const session = vi.hoisted(() => ({
  current: { kind: "editor", sessionId: "same-editor:first-session" },
  listeners: new Set<() => void>(),
}));
vi.mock("@camera-path/api/identity/auth-provider", () => {
  const editorSettingsAuth = {
    read: () => session.current,
    subscribe(listener: () => void) {
      session.listeners.add(listener);
      return () => {
        session.listeners.delete(listener);
      };
    },
  };
  return { useAuth: () => ({ canEdit: true, editorSettingsAuth }) };
});
vi.mock("@camera-path/scene-runtime/viewport/use-mobile-scene", () => ({
  useMobileScene: () => false,
}));

const project = "history-fixture";
const path = `/api/v1/projects/${project}/scene-history`;

function renderHistory() {
  session.current = { kind: "editor", sessionId: "same-editor:first-session" };
  rememberProjectRevision(project, 3);
  const store = createEditorStore();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const renderWorkspaceSibling = vi.fn();
  function WorkspaceSibling() {
    renderWorkspaceSibling();
    return null;
  }
  render(
    <QueryClientProvider client={client}>
      <EditorStoreProvider store={store}>
        <SceneHistoryShortcuts projectId={project} active />
        <WorkspaceSibling />
      </EditorStoreProvider>
    </QueryClientProvider>,
  );
  return { store, client, renderWorkspaceSibling };
}

function history(revision = 3, entryId = 2) {
  return Response.json(
    { revision, undo: [{ id: entryId, label: "Move" }], redo: [] },
    { headers: { ETag: `"${revision}"` } },
  );
}

function undo() {
  return fireEvent.keyDown(window, { key: "z", ctrlKey: true });
}

afterEach(() => {
  cleanup();
  forgetProjectRevision(project);
  vi.unstubAllGlobals();
});

it("keeps history revision updates inside the shortcut owner", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(history())
    .mockResolvedValueOnce(history(4));
  vi.stubGlobal("fetch", fetcher);
  const { client, renderWorkspaceSibling } = renderHistory();
  await waitFor(() =>
    expect(
      client.getQueryData([path, session.current.sessionId, 3]),
    ).toBeTruthy(),
  );
  await act(async () => rememberProjectRevision(project, 4));
  await waitFor(() =>
    expect(
      client.getQueryData([path, session.current.sessionId, 4]),
    ).toBeTruthy(),
  );
  expect(renderWorkspaceSibling).toHaveBeenCalledOnce();
});

it("uses live scene and pending-write state before dispatching the shortcut", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(history());
  vi.stubGlobal("fetch", fetcher);
  const { store, client } = renderHistory();
  await waitFor(() =>
    expect(
      client.getQueryData([path, session.current.sessionId, 3]),
    ).toBeTruthy(),
  );
  const pending = Promise.withResolvers<void>();
  const mutation = client
    .getMutationCache()
    .build(client, { mutationFn: () => pending.promise });
  let write: Promise<void>;
  act(() => {
    store.setState({
      tool: { activeTool: "object-transform", pendingCloud: null },
    });
    expect(undo()).toBe(true);
    store.setState({ tool: { activeTool: null, pendingCloud: null } });
    // The transform tool has released the UI, but its save still owns the mutation slot.
    write = mutation.execute(undefined);
    expect(undo()).toBe(true);
  });
  await act(async () => {
    pending.resolve();
    await write;
  });
  act(() => {
    store.setState({
      heldCommentAfter: {} as NonNullable<EditorState["heldCommentAfter"]>,
    });
    expect(undo()).toBe(true);
    store.setState({
      heldCommentAfter: null,
      sceneApplyHandoff: {} as NonNullable<EditorState["sceneApplyHandoff"]>,
    });
    expect(undo()).toBe(true);
    store.setState({
      sceneApplyHandoff: null,
      sceneReviewNotice: { kind: "pending", text: "Applying" },
    });
    expect(undo()).toBe(true);
    store.setState({ sceneReviewNotice: null });
  });
  expect(fetcher).toHaveBeenCalledOnce();
  const post = Promise.withResolvers<Response>();
  fetcher
    .mockReturnValueOnce(post.promise)
    .mockImplementation(async () => history(4));
  expect(undo()).toBe(false);
  expect(fetcher).toHaveBeenCalledTimes(2);
  const [, options] = fetcher.mock.calls[1];
  const headers = new Headers(options?.headers);
  expect(headers.get("If-Match")).toBe('"3"');
  expect(headers.get(SCENE_HISTORY_SESSION_HEADER)).toBe(
    session.current.sessionId,
  );
  expect(options?.body).toBe('{"entry_id":2,"direction":"undo"}');
  await act(async () => {
    post.resolve(history(4));
  });
});

it("yields only a modifier-armed placement preview, not a tool, contact or draft", async () => {
  const post = Promise.withResolvers<Response>();
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(history())
    .mockReturnValueOnce(post.promise)
    .mockImplementation(async () => history(4));
  vi.stubGlobal("fetch", fetcher);
  const { store, client } = renderHistory();
  const actions = createEditorActions(store);
  await waitFor(() =>
    expect(
      client.getQueryData([path, session.current.sessionId, 3]),
    ).toBeTruthy(),
  );

  actions.setActiveTool("anchor-height");
  actions.setActiveTool("comment", { commentPlacementModifier: "Control" });
  expect(store.getState().tool.activeTool).toBe("anchor-height");
  expect(undo()).toBe(true);
  actions.setActiveTool("comment");
  expect(undo()).toBe(true);
  actions.setActiveTool(null);
  actions.setActiveTool("comment", { commentPlacementModifier: "Control" });
  expect(fireEvent.keyDown(window, { key: "z", metaKey: true })).toBe(true);
  fireEvent.pointerDown(window, { pointerId: 1, buttons: 1 });
  expect(undo()).toBe(true);
  fireEvent.pointerCancel(window, { pointerId: 1 });
  const draft: EditorState["desktopCommentDraft"] = {
    kind: "surface",
    hit: { position: [0, 0, 0], normal: [0, 1, 0], sceneObjectId: null },
  };
  store.setState({ desktopCommentDraft: draft });
  expect(undo()).toBe(true);
  expect(store.getState().desktopCommentDraft).toBe(draft);
  store.setState({ desktopCommentDraft: null });
  const drawing = document.body.appendChild(document.createElement("canvas"));
  drawing.dataset.sceneAnnotation = "";
  try {
    expect(fireEvent.keyDown(drawing, { key: "z", ctrlKey: true })).toBe(true);
  } finally {
    drawing.remove();
  }
  expect(fetcher).toHaveBeenCalledOnce();
  expect(undo()).toBe(false);
  expect(store.getState().tool.activeTool).toBe("comment");
  expect(undo()).toBe(true); // The pending replay still owns the chord.
  expect(fetcher).toHaveBeenCalledTimes(2);
  await act(async () => post.resolve(history(4)));
});

it("does not give a new same-editor session an old history result or replay side effect", async () => {
  const oldPost = Promise.withResolvers<Response>();
  const newRead = Promise.withResolvers<Response>();
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(history())
    .mockReturnValueOnce(oldPost.promise)
    .mockReturnValueOnce(newRead.promise);
  vi.stubGlobal("fetch", fetcher);
  const { client } = renderHistory();
  await waitFor(() =>
    expect(
      client.getQueryData([path, session.current.sessionId, 3]),
    ).toBeTruthy(),
  );
  expect(undo()).toBe(false);
  act(() => {
    session.current = {
      kind: "editor",
      sessionId: "same-editor:replacement-session",
    };
    session.listeners.forEach((listener) => listener());
    expect(undo()).toBe(true);
  });
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
  expect(
    new Headers(fetcher.mock.calls[2][1]?.headers).get(
      SCENE_HISTORY_SESSION_HEADER,
    ),
  ).toBe(session.current.sessionId);
  await act(async () => {
    oldPost.resolve(history(42));
  });
  expect(getLatestObservedProjectRevision(project)).toBe(3);
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(undo()).toBe(true);
  await act(async () => {
    newRead.resolve(history(3, 3));
  });
  await waitFor(() =>
    expect(
      client.getQueryData([path, session.current.sessionId, 3]),
    ).toBeTruthy(),
  );
  const expired = vi.fn();
  window.addEventListener("camera-path-auth-expired", expired, { once: true });
  fetcher.mockResolvedValueOnce(Response.json({}, { status: 401 }));
  fetcher.mockResolvedValueOnce(Response.json({}, { status: 401 }));
  expect(undo()).toBe(false);
  expect(fetcher.mock.calls[3][1]?.body).toBe(
    '{"entry_id":3,"direction":"undo"}',
  );
  await waitFor(() =>
    expect(
      client.getQueryData([path, session.current.sessionId, 3]),
    ).toBeNull(),
  );
  expect(expired).not.toHaveBeenCalled();
  window.removeEventListener("camera-path-auth-expired", expired);
});
