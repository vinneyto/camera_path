// @vitest-environment happy-dom
import { readSelectedObjectId } from "@camera-path/store";
import { readDesktopCommentSelection } from "@camera-path/store";
import {
  createEditorActions,
  EditorActionsProvider,
} from "@camera-path/actions";
import { forgetProjectRevision } from "@camera-path/api/client/orval-fetch";
import { projectKeys } from "@camera-path/api/project/project-keys";
import { useProjectUpdates } from "@camera-path/api/project/use-project-updates";
import {
  createEditorStore,
  EditorStoreProvider,
  ResourceScopeProvider,
} from "@camera-path/store";
import type { CommentPin, CommentThreadStatus } from "@camera-path/types/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { DesktopCommentsScene } from "./desktop-comments-scene";

vi.mock("@camera-path/api/identity/auth-provider", () => ({
  useAuth: () => ({ canEdit: true }),
}));
vi.mock("@camera-path/scene-runtime/viewport/use-mobile-scene", () => ({
  useMobileScene: () => false,
}));
vi.mock("@react-three/drei", () => ({
  Html: ({ children }: PropsWithChildren) => <>{children}</>,
}));
vi.mock("./use-desktop-comment-placement", () => ({
  useDesktopCommentPlacement: () => null,
}));

const projectId = "workflow-scene";
const pinsPath = projectKeys.commentPins(projectId)[0];
const client = new QueryClient({
  defaultOptions: { queries: { retry: false, staleTime: 10_000 } },
});

class ProjectEventSource extends EventTarget {
  static current: ProjectEventSource;
  constructor() {
    super();
    ProjectEventSource.current = this;
  }
  close() {}
  revision(revision: number) {
    this.dispatchEvent(
      new MessageEvent("project-revision", {
        data: JSON.stringify({ revision }),
      }),
    );
  }
}

function Scene() {
  useProjectUpdates(projectId, true);
  return (
    <>
      <canvas aria-label="Scene canvas" />
      <DesktopCommentsScene />
    </>
  );
}

function setup({ holdInitial = false } = {}) {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const pins: CommentPin[] = [
    {
      id: "waiting",
      text: "Waiting note",
      position: [-1, 0, 0],
      scene_object_id: null,
      status: "not_in_progress",
    },
    {
      id: "working",
      text: "Working note",
      position: [0, 0, 0],
      scene_object_id: null,
      status: "in_progress",
    },
    {
      id: "done",
      text: "Done note",
      position: [1, 0, 0],
      scene_object_id: null,
      status: "done",
    },
  ];
  let revision = 4;
  const reads: string[] = [];
  const initial = Promise.withResolvers<void>();
  vi.stubGlobal("EventSource", ProjectEventSource);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      reads.push(url);
      if (url !== pinsPath) throw new Error(`Unexpected request: ${url}`);
      const response = Response.json(pins, {
        headers: { ETag: `"${revision}"` },
      });
      if (holdInitial && reads.length === 1) await initial.promise;
      return response;
    }),
  );
  if (holdInitial) {
    client.setQueryData(projectKeys.detail(projectId), {
      headers: new Headers({ ETag: '"5"' }),
    });
  }
  render(
    <QueryClientProvider client={client}>
      <ResourceScopeProvider projectId={projectId}>
        <EditorStoreProvider store={store}>
          <EditorActionsProvider actions={actions}>
            <Scene />
          </EditorActionsProvider>
        </EditorStoreProvider>
      </ResourceScopeProvider>
    </QueryClientProvider>,
  );
  return {
    actions,
    reads,
    store,
    releaseInitial: initial.resolve,
    removeWaitingPin() {
      pins.shift();
      revision++;
      act(() => ProjectEventSource.current.revision(revision));
    },
    setWaitingPinStatus(status: CommentThreadStatus) {
      pins[0] = { ...pins[0], status };
      revision++;
      act(() => ProjectEventSource.current.revision(revision));
    },
  };
}

const statusDot = (marker: HTMLElement) =>
  marker.querySelector("[data-comment-status]");
const markerHovered = (marker: HTMLElement) =>
  marker.firstElementChild?.hasAttribute("data-hovered");

afterEach(() => {
  cleanup();
  client.clear();
  forgetProjectRevision(projectId);
  vi.unstubAllGlobals();
});

it("lets an existing desktop marker replace a previewed thread without a write", async () => {
  const { actions, store, reads } = setup();
  await screen.findByRole("button", { name: "Open comment: Waiting note" });
  fireEvent.click(
    screen.getByRole("button", { name: "Open comment: Waiting note" }),
  );
  act(() =>
    actions.showCommentScenePreview({
      owner: "thread",
      etag: '"4"',
      objects: [],
    }),
  );
  const other = screen.getByRole("button", {
    name: "Open comment: Working note",
  });
  expect(other.tabIndex).toBe(0);
  fireEvent.click(other, { detail: 0 });
  expect(readDesktopCommentSelection(store.getState())).toEqual({
    kind: "comment",
    id: "working",
  });
  expect(store.getState().commentScenePreview).toBeNull();
  expect(reads).toEqual([pinsPath]);
});

it("updates only the changed desktop marker while all threads are closed", async () => {
  const { reads, setWaitingPinStatus } = setup();
  const waiting = await screen.findByRole("button", {
    name: "Open comment: Waiting note",
  });
  const working = screen.getByRole("button", {
    name: "Open comment: Working note",
  });
  const done = screen.getByRole("button", { name: "Open comment: Done note" });
  expect(statusDot(waiting)).toBeNull();
  expect(
    screen.getByRole("button", {
      name: "Open comment: Working note",
      description: "In progress",
    }),
  ).toBe(working);
  expect(
    screen.getByRole("button", {
      name: "Open comment: Done note",
      description: "Done",
    }),
  ).toBe(done);
  const yellow = statusDot(working);
  const green = statusDot(done);
  expect(yellow?.getAttribute("data-comment-status")).toBe("in_progress");
  expect(green?.getAttribute("data-comment-status")).toBe("done");
  for (const [status, description] of [
    ["in_progress", "In progress"],
    ["done", "Done"],
    ["not_in_progress", "Not in progress"],
  ] as const) {
    setWaitingPinStatus(status);
    expect(
      await screen.findByRole("button", {
        name: "Open comment: Waiting note",
        description,
      }),
    ).toBe(waiting);
    expect(statusDot(waiting)?.getAttribute("data-comment-status")).toBe(
      status === "not_in_progress" ? undefined : status,
    );
    expect(statusDot(working)).toBe(yellow);
    expect(statusDot(done)).toBe(green);
    expect(waiting.getAttribute("aria-expanded")).toBe("false");
  }
  expect(reads).toEqual(Array(4).fill(pinsPath));
});

it("preserves the existing selection indicator and marker action with a status dot", async () => {
  setup();
  const done = await screen.findByRole("button", {
    name: "Open comment: Done note",
  });
  fireEvent.click(done);
  expect(done.getAttribute("aria-expanded")).toBe("true");
  expect(statusDot(done)?.getAttribute("aria-hidden")).toBe("true");
});

it("moves the outer outline between pins without changing either icon or hit target", async () => {
  const { actions, store } = setup();
  const a = await screen.findByRole("button", {
    name: "Open comment: Waiting note",
  });
  const b = screen.getByRole("button", { name: "Open comment: Done note" });
  const glyphs = [a.firstElementChild, b.firstElementChild] as HTMLElement[];
  const appearance = glyphs.map((glyph) => glyph.getAttribute("style"));
  for (const glyph of glyphs) {
    expect(glyph.classList).toContain(
      "group-aria-expanded/comment-pin:outline-2",
    );
    expect(glyph.classList).toContain(
      "group-aria-expanded/comment-pin:outline-offset-0",
    );
    expect(glyph.classList).toContain(
      "group-aria-expanded/comment-pin:outline-ring",
    );
  }
  expect(a.classList).toContain("size-11");
  expect(b.classList).toContain("size-11");
  fireEvent.click(a);
  expect([a, b].map((pin) => pin.getAttribute("aria-expanded"))).toEqual([
    "true",
    "false",
  ]);
  fireEvent.click(b);
  expect([a, b].map((pin) => pin.getAttribute("aria-expanded"))).toEqual([
    "false",
    "true",
  ]);
  act(() =>
    actions.closeDesktopComment(readDesktopCommentSelection(store.getState())!),
  );
  expect([a, b].map((pin) => pin.getAttribute("aria-expanded"))).toEqual([
    "false",
    "false",
  ]);
  expect([a.firstElementChild, b.firstElementChild]).toEqual(glyphs);
  expect(glyphs.map((glyph) => glyph.getAttribute("style"))).toEqual(
    appearance,
  );
});

it("moves selection from A to B to an object and back to A", async () => {
  const { actions, store } = setup();
  const a = await screen.findByRole("button", {
    name: "Open comment: Waiting note",
  });
  const b = screen.getByRole("button", { name: "Open comment: Done note" });
  fireEvent.click(a);
  expect(store.getState().sceneInteraction.selectedTarget).toEqual({
    kind: "comment",
    id: "waiting",
  });
  fireEvent.click(b);
  expect(a.getAttribute("aria-expanded")).toBe("false");
  expect(b.getAttribute("aria-expanded")).toBe("true");
  act(() => actions.selectObject({ id: "mesh" }));
  expect(b.getAttribute("aria-expanded")).toBe("false");
  expect(readDesktopCommentSelection(store.getState())).toBeNull();
  expect(readSelectedObjectId(store.getState())).toBe("mesh");
  fireEvent.click(a);
  expect(a.getAttribute("aria-expanded")).toBe("true");
  expect(readSelectedObjectId(store.getState())).toBeNull();
});

it("uses the shared hover target to darken only the active comment without opening it", async () => {
  const { actions, store } = setup();
  const waiting = await screen.findByRole("button", {
    name: "Open comment: Waiting note",
  });
  const done = screen.getByRole("button", { name: "Open comment: Done note" });

  act(() => actions.hoverObject({ id: "model" }));
  fireEvent.pointerOver(waiting, { pointerType: "mouse" });
  expect(store.getState().sceneInteraction.hoveredObjectId).toBe(
    "comment:waiting",
  );
  expect(markerHovered(waiting)).toBe(true);
  expect(markerHovered(done)).toBe(false);

  fireEvent.pointerOut(waiting, { relatedTarget: done, pointerType: "mouse" });
  fireEvent.pointerOver(done, { relatedTarget: waiting, pointerType: "mouse" });
  expect(store.getState().sceneInteraction.hoveredObjectId).toBe(
    "comment:done",
  );
  expect(markerHovered(waiting)).toBe(false);
  expect(markerHovered(done)).toBe(true);
  expect(done.getAttribute("aria-expanded")).toBe("false");
  expect(statusDot(done)?.getAttribute("data-comment-status")).toBe("done");
  expect(readDesktopCommentSelection(store.getState())).toBeNull();
  expect(readSelectedObjectId(store.getState())).toBeNull();

  fireEvent.pointerOut(done, { pointerType: "mouse" });
  expect(store.getState().sceneInteraction.hoveredObjectId).toBeNull();
  expect(markerHovered(done)).toBe(false);

  act(() => actions.hoverObject({ id: "comment:done" }));
  expect(markerHovered(done)).toBe(true);
  fireEvent.click(done);
  expect(done.getAttribute("aria-expanded")).toBe("true");
  fireEvent.pointerOut(done, { pointerType: "mouse" });
  expect(markerHovered(done)).toBe(false);
  expect(done.getAttribute("aria-expanded")).toBe("true");
});

it("keeps the pin hovered after the canvas leave without needing another move", async () => {
  const { actions, store } = setup();
  const waiting = await screen.findByRole("button", {
    name: "Open comment: Waiting note",
  });
  const canvas = screen.getByLabelText("Scene canvas");
  canvas.addEventListener("pointerleave", () =>
    actions.hoverObject({ id: null }),
  );
  act(() => actions.hoverObject({ id: "model" }));

  // A DOM boundary change may have no pointermove. The outgoing pointerout
  // precedes the canvas's native leave cleanup and the incoming pointerover.
  fireEvent.pointerOut(canvas, {
    relatedTarget: waiting,
    pointerType: "mouse",
  });
  act(() => {
    canvas.dispatchEvent(
      new PointerEvent("pointerleave", {
        relatedTarget: waiting,
        pointerType: "mouse",
      }),
    );
  });
  expect(store.getState().sceneInteraction.hoveredObjectId).toBeNull();
  fireEvent.pointerOver(waiting, {
    relatedTarget: canvas,
    pointerType: "mouse",
  });
  expect(store.getState().sceneInteraction.hoveredObjectId).toBe(
    "comment:waiting",
  );
  expect(markerHovered(waiting)).toBe(true);
});

it("clears hover when the pin disappears without waiting for pointerout", async () => {
  const { actions, removeWaitingPin, store } = setup();
  const waiting = await screen.findByRole("button", {
    name: "Open comment: Waiting note",
  });
  act(() => actions.hoverObject({ id: "comment:waiting" }));
  removeWaitingPin();
  await waitFor(() => expect(waiting.isConnected).toBe(false));
  expect(store.getState().sceneInteraction.hoveredObjectId).toBeNull();
});

it("does not hover for touch or drags and never clears another target from a late leave or teardown", async () => {
  const { actions, removeWaitingPin, store } = setup();
  const waiting = await screen.findByRole("button", {
    name: "Open comment: Waiting note",
  });
  fireEvent.pointerOver(waiting, { pointerType: "touch" });
  fireEvent.pointerMove(waiting, { pointerType: "mouse", buttons: 1 });
  expect(store.getState().sceneInteraction.hoveredObjectId).toBeNull();
  waiting.focus();
  expect(document.activeElement).toBe(waiting);
  expect(store.getState().sceneInteraction.hoveredObjectId).toBeNull();

  fireEvent.pointerMove(waiting, { pointerType: "pen" });
  expect(store.getState().sceneInteraction.hoveredObjectId).toBe(
    "comment:waiting",
  );
  fireEvent.pointerCancel(waiting, { pointerType: "pen" });
  expect(store.getState().sceneInteraction.hoveredObjectId).toBeNull();

  act(() => actions.hoverObject({ id: "model" }));
  fireEvent.pointerOut(waiting, { pointerType: "mouse" });
  removeWaitingPin();
  await waitFor(() => expect(waiting.isConnected).toBe(false));
  expect(store.getState().sceneInteraction.hoveredObjectId).toBe("model");
});

it("catches up a delayed first pin-list read to the revision announced while no thread is open", async () => {
  const { reads, releaseInitial, setWaitingPinStatus } = setup({
    holdInitial: true,
  });
  expect(reads).toEqual([pinsPath]);
  setWaitingPinStatus("in_progress");
  await act(async () => releaseInitial());
  const waiting = await screen.findByRole("button", {
    name: "Open comment: Waiting note",
  });
  await waitFor(() => expect(reads).toEqual([pinsPath, pinsPath]));
  await waitFor(() =>
    expect(statusDot(waiting)?.getAttribute("data-comment-status")).toBe(
      "in_progress",
    ),
  );
});

it.each(["before", "after"])(
  "refreshes on return to orbit when the scene hides the pins %s a revision arrives",
  async (hide) => {
    const { actions, reads, releaseInitial, setWaitingPinStatus } = setup({
      holdInitial: true,
    });
    expect(reads).toEqual([pinsPath]);
    if (hide === "before") act(() => actions.setCameraMode("trajectory"));
    setWaitingPinStatus("in_progress");
    if (hide === "after") act(() => actions.setCameraMode("trajectory"));
    await act(async () => releaseInitial());
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(reads).toEqual([pinsPath]);
    act(() => actions.setCameraMode("orbit"));
    const waiting = await screen.findByRole("button", {
      name: "Open comment: Waiting note",
    });
    await waitFor(() =>
      expect(statusDot(waiting)?.getAttribute("data-comment-status")).toBe(
        "in_progress",
      ),
    );
    expect(reads).toEqual([pinsPath, pinsPath]);
  },
);
