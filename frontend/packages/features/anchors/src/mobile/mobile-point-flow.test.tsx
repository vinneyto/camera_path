// @vitest-environment happy-dom

import { ContextMenuProvider } from "@camera-path/ui-kit/context-menu-provider";
import {
  createEditorActions,
  EditorActionsProvider,
} from "@camera-path/actions";
import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
import {
  REVIEWED_COMMENT_SESSION_HEADER,
  REVIEWED_COMMENT_SESSION_UNVERIFIED,
} from "@camera-path/api/identity/reviewed-comment-session";
import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  forgetProjectRevision,
  rememberProjectRevision,
} from "@camera-path/api/client/orval-fetch";
import {
  ViewportProvider,
  useViewportServices,
} from "@camera-path/scene-runtime/viewport/viewport-provider";
import type { SceneEvents } from "@camera-path/scene-runtime/viewport/scene-events";
import type { ViewportFrameCapture } from "@camera-path/scene-runtime/viewport/viewport-frame-capture";
import {
  createEditorStore,
  EditorStoreProvider,
  ResourceScopeProvider,
} from "@camera-path/store";
import type {
  CommentPreviewHit,
  MobilePointSelection,
} from "@camera-path/types/editor-state";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useEffect } from "react";
import type { ThreeEvent } from "@react-three/fiber";
import { PerspectiveCamera } from "three";
import { afterEach, expect, it, vi } from "vitest";
import { MobilePointOverlay } from "./mobile-point-overlay";
import { MobilePointsScene } from "./mobile-points-scene";

const scene = vi.hoisted(() => ({
  canvas: null as HTMLCanvasElement | null,
  events: null as SceneEvents | null,
  capture: null as ViewportFrameCapture | null,
  replyReady: false,
}));

vi.mock("@camera-path/actions", async (original) => ({
  ...(await original<typeof import("@camera-path/actions")>()),
  useSceneObjectActionMutation: () => ({}),
}));
vi.mock(
  "@camera-path/actions/mutations/comment-pins/use-comment-pin-mutation",
  () => ({
    useCommentPinMutation: () => ({}),
  }),
);
vi.mock("@camera-path/api/resources/use-comment-thread", () => ({
  useCommentThread: (pin: string | undefined) =>
    scene.replyReady && pin
      ? { data: { status: 200, data: { pin: { id: pin }, messages: [] } } }
      : {},
}));
vi.mock("@camera-path/api/identity/auth-provider", () => ({
  useAuth: () => ({ canEdit: true, userId: "editor-id" }),
}));
vi.mock("@camera-path/api/resources", () => ({
  useSceneModels: () => ({ data: { data: [{ id: "model", name: "Chair" }] } }),
}));
vi.mock("@camera-path/api/resources/use-comment-pins", () => ({
  useCommentPins: () => ({
    data: {
      status: 200,
      data: [{ id: "other", text: "Other pin", position: [1, 2, 1] }],
      headers: new Headers(),
    },
  }),
}));
vi.mock("@camera-path/scene-runtime/viewport/use-mobile-scene", () => ({
  useMobileScene: () => true,
}));
vi.mock("@react-three/fiber", async (original) => ({
  ...(await original<typeof import("@react-three/fiber")>()),
  useThree: (
    select: (state: {
      gl: { domElement: HTMLCanvasElement | null };
    }) => unknown,
  ) => select({ gl: { domElement: scene.canvas } }),
}));
vi.mock("./mobile-point-marker", () => ({
  MobilePointMarker: ({
    text,
    onOpen,
  }: {
    text?: string;
    onOpen?: () => void;
  }) =>
    text ? (
      <button onClick={onOpen} disabled={!onOpen}>
        {text}
      </button>
    ) : (
      <span data-testid="surface-marker" />
    ),
}));

function ConnectEvents() {
  const { events, frameCapture } = useViewportServices();
  useEffect(() => {
    scene.events = events;
    scene.capture = frameCapture;
  }, [events, frameCapture]);
  return null;
}

const point = {
  kind: "surface",
  modelId: "model",
  hit: { position: [1, 2, 3], normal: [0, 1, 0] },
} satisfies Extract<MobilePointSelection, { kind: "surface" }>;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  onlineManager.setOnline(true);
  forgetProjectRevision("mobile-point-flow");
  scene.canvas?.remove();
  scene.events = null;
  scene.capture = null;
  scene.replyReady = false;
  vi.useRealTimers();
});

const activePlayContacts = [
  "active Play model: seek during hold",
  "active Play grid: seek during hold",
  "active Play model: seek before down without redraw",
  "active Play grid: seek before down without redraw",
  "active Play model: freeze the fresh frame despite a tick",
  "active Play grid: freeze the fresh frame despite a tick",
];

const recoveryCases = [
  "paused camera frame contact",
  ...activePlayContacts,
  "edited",
  "same text after edits",
  "unchanged",
  "different composer",
  "close without hold",
  "close before lost receipt",
  "queued retry ABA",
  "same-contact retry",
  "fresh queued ABA",
  "fresh ABA then acknowledged",
  "repair lost then close",
  "repair ABA then acknowledged",
  "repair ABA then stale acknowledgment",
  "repair queued ABA",
  "repair same-contact retry",
  "preview ABA then acknowledged",
  "preview ABA then lost",
  "preview queued ABA",
  "reviewed resend queued ABA",
  "reviewed resend ABA then acknowledged",
  "native session absent",
  "native session replacement before retry",
  "native session replacement while retry paused",
  "native session same while retry paused",
  "native session proxy cannot confirm retry",
  "native session logout while retry paused",
  "saved attachments ordinary",
  "saved attachments replace and re-add",
  "saved attachments ordinary retry",
  "saved attachments preview",
  "saved attachments grouped GET with a replacement screenshot",
  "saved attachments different composer",
  "saved attachments unchanged in Camera View",
  "saved attachments newer draft in Camera View",
  "saved attachments unchanged in Orbit",
];
it.each(recoveryCases)("native touch draft recovery: %s", async (draftCase) => {
  const store = createEditorStore();
  const client = new QueryClient();
  const sessionA = {
    user_id: "editor-id",
    username: "editor@example.test",
    session_id: "editor-session",
  };
  const sessionB = { ...sessionA, session_id: "replacement-session" };
  client.setQueryData(editorSessionQueryKey, sessionA);
  rememberProjectRevision("mobile-point-flow", 7);
  const receipt = Promise.withResolvers<Response>();
  const save = vi
    .fn<(url: string, init?: RequestInit) => Promise<Response>>()
    .mockReturnValue(receipt.promise);
  const checkReceipt = vi
    .fn<(url: string, init?: RequestInit) => Promise<Response>>()
    .mockImplementation(async () =>
      Response.json({ id: "original-pin" }, { headers: { ETag: '"9"' } }),
    );
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    if (
      url.startsWith("/api/v1/projects") &&
      !url.includes("/mobile-point-flow/")
    )
      return Promise.resolve(
        Response.json([{ id: "linked", name: "Linked project" }]),
      );
    return url.includes("/thread-receipts/")
      ? checkReceipt(url, init)
      : save(url, init);
  });
  const actions = createEditorActions(store);
  const canvas = document.createElement("canvas");
  document.body.append(canvas);
  scene.canvas = canvas;
  const touch = { pointerId: 2, pointerType: "touch", isPrimary: true };
  function beginHold(
    modelId: string | null = point.modelId,
    commentPreview?: CommentPreviewHit,
  ) {
    const event = new PointerEvent("pointerdown", {
      ...touch,
      bubbles: true,
    });
    canvas.dispatchEvent(event);
    const placementFrame = scene.capture!.createCommentPlacementFrame();
    scene.events!.emit("surfacePointerDown", {
      hit: {
        ...point.hit,
        ...(placementFrame && { placementFrame }),
        sceneObjectId: modelId ?? undefined,
        commentPreview,
        resolveSurfaceNormal: () => [0, 0, 1],
      },
      event: {
        object: { userData: { sceneObjectID: "asset-metadata-decoy" } },
        nativeEvent: event,
      } as unknown as ThreeEvent<PointerEvent>,
    });
  }
  function release() {
    fireEvent.pointerUp(canvas, touch);
    return fireEvent.touchEnd(canvas);
  }
  function hold(start = () => beginHold()) {
    vi.useFakeTimers();
    act(() => {
      start();
      vi.advanceTimersByTime(500);
    });
    vi.useRealTimers();
  }
  render(
    <QueryClientProvider client={client}>
      <ResourceScopeProvider projectId="mobile-point-flow">
        <EditorStoreProvider store={store}>
          <EditorActionsProvider actions={actions}>
            <ContextMenuProvider>
              <ViewportProvider>
                <MobilePointsScene />
                <MobilePointOverlay />
                <ConnectEvents />
              </ViewportProvider>
            </ContextMenuProvider>
          </EditorActionsProvider>
        </EditorStoreProvider>
      </ResourceScopeProvider>
    </QueryClientProvider>,
  );

  expect(store.getState().tool.activeTool).toBeNull();
  expect(screen.queryByRole("button", { name: "Place point" })).toBeNull();
  const held = { objects: [] };
  function enterHold() {
    store.setState((state) => ({
      heldCommentAfter: held,
      commentSurfaceEpoch: state.commentSurfaceEpoch + 1,
    }));
  }
  vi.useFakeTimers();
  act(() => {
    beginHold();
    enterHold();
    actions.selectMobilePoint(point);
    expect(store.getState().mobilePointSelection).toBeNull();
    store.setState({ heldCommentAfter: null });
    vi.advanceTimersByTime(500);
  });
  expect(store.getState().mobilePointSelection).toBeNull();
  release();
  vi.useRealTimers();
  // The grid has no scene_object_id; it uses the same native long press.
  vi.useFakeTimers();
  act(() => {
    beginHold(null);
    enterHold();
    store.setState({ heldCommentAfter: null });
    vi.advanceTimersByTime(500);
  });
  expect(store.getState().mobilePointSelection).toBeNull();
  release();
  vi.useRealTimers();
  if (draftCase === "paused camera frame contact") {
    const capture = scene.capture!;
    const disconnect = capture.connect(() => {});
    const matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const view = {
      version: 1 as const,
      raster_width: 1,
      raster_height: 1,
      css_width: 1,
      css_height: 1,
      view_matrix: matrix,
      projection_matrix: matrix,
      ndc_depth: "minus_one_to_one" as const,
    };
    for (const modelId of [null, point.modelId]) {
      act(() => {
        actions.setCameraMode("trajectory");
        actions.setPlaybackFrame({ elapsed: 2, pathPosition: 0.4 });
        capture.recordView(view, 1);
      });
      hold(() => beginHold(modelId));
      release();
      expect(store.getState().mobilePointSelection).toBeNull();
      capture.recordView(view, 2, undefined, {
        playback: store.getState().playback,
      });
      act(() => actions.setPlaybackFrame({ elapsed: 2, pathPosition: 0.5 }));
      hold(() => beginHold(modelId));
      release();
      expect(store.getState().mobilePointSelection).toBeNull();
      capture.recordView(view, 2, undefined, {
        playback: store.getState().playback,
      });
      vi.useFakeTimers();
      act(() => {
        beginHold(modelId);
        actions.setPlaybackFrame({ elapsed: 3, pathPosition: 0.6 });
        actions.setPlaybackFrame({ elapsed: 2, pathPosition: 0.4 });
        capture.recordView(view, 2);
        vi.advanceTimersByTime(500);
      });
      release();
      vi.useRealTimers();
      expect(store.getState().mobilePointSelection).toBeNull();
      hold(() => beginHold(modelId));
      expect(store.getState().mobilePointSelection).toMatchObject({
        modelId,
        placementFrame: { elapsedSeconds: 2 },
      });
      release();
      act(() =>
        actions.closeMobilePoint(store.getState().mobilePointSelection!),
      );
    }
    expect(save).not.toHaveBeenCalled();
    disconnect();
    return;
  }
  if (activePlayContacts.includes(draftCase)) {
    const modelId = draftCase.startsWith("active Play model")
      ? point.modelId
      : null;
    const capture = scene.capture!;
    const disconnect = capture.connect(() => {});
    const camera = new PerspectiveCamera(50, 1, 0.1, 100);
    const frameAt = (elapsed: number) => ({
      elapsed,
      pathPosition: elapsed / 10,
    });
    function sampleCamera(pathPosition: number) {
      camera.position.set(10 * pathPosition, 2, 5);
      camera.updateMatrixWorld();
      return camera.matrixWorldInverse.toArray();
    }
    const draw = () => {
      const { playback } = store.getState();
      const view = {
        version: 1 as const,
        raster_width: 1,
        raster_height: 1,
        css_width: 1,
        css_height: 1,
        view_matrix: sampleCamera(playback.pathPosition),
        projection_matrix: camera.projectionMatrix.toArray(),
        ndc_depth: "minus_one_to_one" as const,
      };
      capture.recordView(view, playback.elapsed, undefined, {
        playback,
        playbackEpoch: actions.getTouchScrollEpoch(),
      });
      return view;
    };
    // The production scroller pauses in document capture, after the gesture's
    // window listener and before the canvas surface event.
    const pauseOnDown = () => actions.setPlaying(false);
    document.addEventListener("pointerdown", pauseOnDown, true);
    try {
      act(() => {
        actions.setCameraMode("trajectory");
        actions.setPlaying(true, frameAt(2));
      });
      draw();
      if (draftCase.endsWith("seek before down without redraw")) {
        // Even a seek to the same elapsed time must fence the old route sample.
        const sought = { elapsed: 2, pathPosition: 0.5 };
        act(() => actions.setPlaybackFrame(sought));
        hold(() => beginHold(modelId));
        expect(store.getState().playback).toMatchObject(sought);
        expect(store.getState().mobilePointSelection).toBeNull();
      } else if (draftCase.endsWith("seek during hold")) {
        vi.useFakeTimers();
        act(() => {
          beginHold(modelId);
          actions.setPlaybackFrame(frameAt(7));
          draw();
          vi.advanceTimersByTime(500);
        });
        expect(store.getState().playback).toMatchObject(frameAt(7));
        expect(store.getState().mobilePointSelection).toBeNull();
      } else {
        act(() => actions.setPlaybackFrame(frameAt(6)));
        const view = draw();
        act(() => actions.advancePlayback(0.5, 10, frameAt));
        expect(store.getState().playback.elapsed).toBe(6.5);
        hold(() => beginHold(modelId));
        expect(store.getState().mobilePointSelection).toMatchObject({
          modelId,
          placementFrame: { elapsedSeconds: 6, sceneView: view },
        });
        const { playback } = store.getState();
        expect(playback).toMatchObject({ ...frameAt(6), playing: false });
        expect(sampleCamera(playback.pathPosition)).toEqual(view.view_matrix);
      }
      release();
      expect(save).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("pointerdown", pauseOnDown, true);
      disconnect();
    }
    return;
  }
  hold();
  expect(store.getState().mobilePointSelection).toEqual(point);
  expect(screen.getByTestId("surface-marker")).toBeTruthy();
  expect(screen.getByRole("dialog", { name: "Chair" })).toBeTruthy();
  const field = screen.getByRole("textbox");
  expect(document.activeElement).not.toBe(field);
  expect(release()).toBe(false);
  expect(document.activeElement).toBe(field);
  expect(screen.getByRole("textbox")).toBe(field);
  fireEvent.change(field, { target: { value: "Unsaved draft" } });
  // A mouse drag released within another pin's hit area can generate a click.
  fireEvent.click(screen.getByRole("button", { name: "Other pin" }));
  expect(store.getState().mobilePointSelection).toEqual(point);
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(
    "Unsaved draft",
  );
  onlineManager.setOnline(false);
  fireEvent.click(screen.getByRole("button", { name: "Send comment" }));
  await waitFor(() =>
    expect(
      client
        .getMutationCache()
        .getAll()
        .some(({ state }) => state.isPaused),
    ).toBe(true),
  );
  act(() => {
    enterHold();
    store.setState({ heldCommentAfter: null });
    onlineManager.setOnline(true);
  });
  await waitFor(() =>
    expect(
      client
        .getMutationCache()
        .getAll()
        .some(({ state }) => state.status === "error"),
    ).toBe(true),
  );
  fireEvent.click(screen.getByRole("button", { name: "Send comment" }));
  expect(save).not.toHaveBeenCalled();
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(
    "Unsaved draft",
  );

  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(screen.queryByTestId("surface-marker")).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(save).not.toHaveBeenCalled();

  hold();
  release();
  expect(document.activeElement).toBe(screen.getByRole("textbox"));
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "Test" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Send comment" }));
  await waitFor(() => expect(save).toHaveBeenCalledOnce());
  act(enterHold);
  await act(async () =>
    receipt.resolve(
      Response.json(
        { pin: { id: "new-pin" }, message: { id: "message", text: "Test" } },
        { status: 201, headers: { ETag: '"8"' } },
      ),
    ),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(save).toHaveBeenCalledOnce();
  const [url, init] = save.mock.calls[0];
  expect(url).toBe("/api/v1/projects/mobile-point-flow/comment-pins/thread");
  expect(init?.method).toBe("POST");
  expect(JSON.parse(String(init?.body))).toEqual({
    position: [1, 2, 3],
    text: "Test",
    scene_object_id: "model",
    client_message_id: expect.any(String),
  });
  act(() => store.setState({ heldCommentAfter: null }));
  expect(store.getState().tool.activeTool).toBeNull();

  hold();
  act(() => actions.setActiveTool("cloud"));
  expect(store.getState().mobilePointSelection).toBeNull();
  expect(screen.queryByTestId("surface-marker")).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
  release();

  act(() => actions.setActiveTool(null));
  vi.useFakeTimers();
  act(beginHold);
  act(() => actions.setPlaying(true));
  act(() => vi.advanceTimersByTime(500));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(store.getState().mobilePointSelection).toBeNull();

  act(() => actions.setPlaying(false));
  vi.useRealTimers();
  hold();
  release();
  const project = "mobile-point-flow";
  const authority = actions.connectSceneReviewAuthority(project, client);
  let base = { objects: [], etag: '"8"' };
  let viewport: ReturnType<typeof actions.connectSceneReview>;
  act(() => {
    viewport = actions.connectSceneReview(
      project,
      () => base,
      undefined,
      undefined,
      false,
      (previous, revision) =>
        base.etag === `"${revision + 1}"`
          ? { base: { ...base, etag: previous.etag } }
          : undefined,
    );
    expect(
      actions.providePendingScenePreview(
        base,
        {
          scene_revision: 8,
          protected_object_ids: [],
          proposals: [
            {
              pin_id: "other",
              pin_ids: ["other"],
              proposal_id: "proposal",
              receipt: null,
              state: "draft",
              revision: 1,
              operations: [
                {
                  op: "create_model",
                  object_id: "202cd23f-b039-44c8-beed-f77bd7faf846",
                  data: {
                    name: "Already drawn After model",
                    primitive: { type: "cube" },
                  },
                },
              ],
            },
          ],
        },
        new Map(),
        actions.getSceneReviewEditor(project)!,
      ),
    ).toBe(true);
  });
  const after = store.getState().pendingScenePreview!.presentation;
  act(() => actions.recordSceneReviewFrame(after, true, null, () => true));
  async function chooseFile(name: string) {
    fireEvent.change(screen.getByLabelText("Choose comment files"), {
      target: {
        files: [new File(["%PDF-1.4\n"], name, { type: "application/pdf" })],
      },
    });
    return screen.findByRole("button", { name: `Remove ${name}` });
  }
  if (draftCase.startsWith("native session ")) {
    try {
      await chooseFile("original.pdf");
      const field = screen.getByRole<HTMLTextAreaElement>("textbox");
      const contact = store.getState().mobilePointSelection;
      fireEvent.change(field, { target: { value: "Original for session A" } });
      const absent = draftCase.endsWith("absent");
      if (absent)
        act(() =>
          client.setQueryData(editorSessionQueryKey, {
            ...sessionA,
            session_id: undefined,
          }),
        );
      save.mockRejectedValueOnce(new Error("Original response lost"));
      await act(async () =>
        fireEvent.click(screen.getByRole("button", { name: "Send comment" })),
      );
      if (absent) {
        expect(save).toHaveBeenCalledTimes(1); // only the earlier positive control
        expect(field.value).toBe("Original for session A");
        expect(
          screen.getByRole("button", { name: "Remove original.pdf" }),
        ).toBeTruthy();
        return;
      }
      const retry = await screen.findByRole("button", {
        name: "Retry original comment",
      });
      const [url, original] = save.mock.calls[1];
      const submitted = JSON.parse(String(original?.body));
      fireEvent.change(field, { target: { value: "Newer unsent text" } });
      const same = draftCase.includes("same while");
      const logout = draftCase.includes("logout");
      const proxyDenied = draftCase.includes("proxy");
      const replacedBefore = draftCase.endsWith("before retry");
      if (!replacedBefore && !proxyDenied) onlineManager.setOnline(false);
      save.mockImplementationOnce(async () => {
        if (proxyDenied)
          return Response.json(
            { code: REVIEWED_COMMENT_SESSION_UNVERIFIED },
            { status: 409 },
          );
        throw new Error("Synthetic retry response lost");
      });
      if (replacedBefore)
        act(() => client.setQueryData(editorSessionQueryKey, sessionB));
      await act(async () => retry.click());
      if (!replacedBefore && !proxyDenied) {
        await waitFor(() =>
          expect(
            client.getMutationCache().getAll().at(-1)?.state.isPaused,
          ).toBe(true),
        );
        expect(save).toHaveBeenCalledTimes(2);
        await act(async () => {
          client.setQueryData(
            editorSessionQueryKey,
            same
              ? { ...sessionA, username: "refreshed@example.test" }
              : logout
                ? null
                : sessionB,
          );
          onlineManager.setOnline(true);
        });
        await waitFor(() =>
          expect(client.getMutationCache().getAll().at(-1)?.state.status).toBe(
            "error",
          ),
        );
      }
      expect(save).toHaveBeenCalledTimes(same || proxyDenied ? 3 : 2);
      expect(
        new Headers(original?.headers).get(REVIEWED_COMMENT_SESSION_HEADER),
      ).toBe(sessionA.session_id);
      expect(checkReceipt).not.toHaveBeenCalled();
      expect(store.getState().mobilePointSelection).toBe(contact);
      if (logout) {
        expect(
          screen.queryByRole("button", { name: "Retry original comment" }),
        ).toBeNull();
        expect(
          screen.queryByRole("button", { name: "Check original save" }),
        ).toBeNull();
        return;
      }
      expect(screen.getByRole("textbox")).toBe(field);
      expect(field.value).toBe("Newer unsent text");
      expect(
        screen.getByRole("button", { name: "Remove original.pdf" }),
      ).toBeTruthy();
      if (same || proxyDenied) {
        const [retryUrl, request] = save.mock.calls[2];
        expect(retryUrl).toBe(url);
        expect(request?.body).toBe(original?.body);
        expect(
          new Headers(request?.headers).get(REVIEWED_COMMENT_SESSION_HEADER),
        ).toBe(sessionA.session_id);
      }
      if (same) return;
      const check = await screen.findByRole("button", {
        name: "Check original save",
      });
      expect(
        screen.queryByRole("button", { name: "Retry original comment" }),
      ).toBeNull();
      if (proxyDenied)
        act(() => client.setQueryData(editorSessionQueryKey, sessionB));
      if (replacedBefore) {
        checkReceipt.mockResolvedValueOnce(
          Response.json(
            { detail: "Comment receipt not found" },
            { status: 404 },
          ),
        );
        fireEvent.click(check);
        await screen.findByText(
          "No saved comment was found. The original request may still complete.",
        );
        expect(
          screen.queryByRole("button", { name: "Retry original comment" }),
        ).toBeNull();
        expect(save).toHaveBeenCalledTimes(2);
        expect(field.value).toBe("Newer unsent text");
      }
      fireEvent.click(check);
      await screen.findByText(
        "The original comment was saved. You can continue with a new comment.",
      );
      expect(checkReceipt).toHaveBeenCalledTimes(replacedBefore ? 2 : 1);
      const [get, read] = checkReceipt.mock.lastCall!;
      expect(get).toBe(
        `/api/v1/projects/mobile-point-flow/comment-pins/thread-receipts/${submitted.client_message_id}`,
      );
      expect(read?.method).toBe("GET");
      expect(
        new Headers(read?.headers).get(REVIEWED_COMMENT_SESSION_HEADER),
      ).toBe(sessionB.session_id);
      expect(store.getState().mobilePointSelection).toBe(contact);
      expect(field.value).toBe("Newer unsent text");
      expect(save).toHaveBeenCalledTimes(proxyDenied ? 3 : 2);
    } finally {
      act(() => {
        viewport.disconnect();
        authority();
      });
    }
    return;
  }
  if (draftCase.startsWith("saved attachments ")) {
    const preview = draftCase.endsWith("preview");
    const changes = draftCase.endsWith("re-add");
    const retry = draftCase.endsWith("retry");
    const grouped = draftCase.includes("grouped GET");
    const different = draftCase.endsWith("different composer");
    const cameraView = draftCase.endsWith("Camera View");
    const unchanged = draftCase.includes("unchanged");
    try {
      const matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
      const pixels = document.createElement("canvas");
      const drawnView = {
        version: 1,
        raster_width: 1,
        raster_height: 1,
        css_width: 1,
        css_height: 1,
        view_matrix: matrix,
        projection_matrix: matrix,
        ndc_depth: "minus_one_to_one",
      } as const;
      const capture = scene.capture!;
      const disconnect = capture.connect(
        () => {},
        undefined,
        undefined,
        () => () => true,
      );
      const screenshot = { ...drawnView, pixels };
      if (cameraView) {
        act(() => {
          actions.setCameraMode("trajectory");
          actions.setPlaying(true, { elapsed: 1, pathPosition: 0.2 });
        });
        hold(); // No admitted playback frame yet: do not fall back to a later pose.
        release();
        expect(store.getState().mobilePointSelection).toBeNull();
        expect(store.getState().playback.playing).toBe(true);
        capture.recordView(drawnView, 1, undefined, {
          playback: store.getState().playback,
          playbackEpoch: actions.getTouchScrollEpoch(),
        });
        capture.recordDisplayed(() => screenshot);
        act(() =>
          actions.advancePlayback(2, 4, (elapsed) => ({
            elapsed,
            pathPosition: elapsed / 4,
          })),
        );
        hold();
        release();
        expect(store.getState().playback.playing).toBe(false);
        expect(store.getState().mobilePointSelection).toMatchObject({
          placementFrame: { elapsedSeconds: 1, sceneView: drawnView },
        });
        capture.recordView({ ...drawnView, view_matrix: [] }, 3);
      }
      if (preview) {
        fireEvent.click(screen.getByRole("button", { name: "Close" }));
        act(() =>
          actions.recordSceneReviewFrame(after, true, null, () => true),
        );
        const hit = actions.readCommentPreviewHit(
          after,
          "202cd23f-b039-44c8-beed-f77bd7faf846",
        );
        expect(hit).toBeDefined();
        hold(() => beginHold(null, hit));
        release();
      } else if (grouped) {
        // Mount the same composer with a current group-contact fence. Group
        // picking/transform and renderer lifetime have separate fixtures.
        act(() => {
          actions.closeMobilePoint(store.getState().mobilePointSelection!);
          actions.selectMobilePoint({ ...point, placementCurrent: () => true });
        });
      }
      scene.replyReady = true;
      const field = screen.getByRole<HTMLTextAreaElement>("textbox");
      fireEvent.change(field, {
        target: { value: "Original with attachments" },
      });
      await chooseFile("sent.pdf");
      if (changes) {
        await chooseFile("remove.pdf");
        await chooseFile("re-add.pdf");
      }
      if (!cameraView) capture.recordDisplayed(() => screenshot);
      vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
        function (this: HTMLCanvasElement) {
          return {
            canvas: this,
            drawImage: vi.fn(),
            clearRect: vi.fn(),
            save: vi.fn(),
            setTransform: vi.fn(),
            restore: vi.fn(),
          } as unknown as CanvasRenderingContext2D;
        },
      );
      vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
        "data:image/png;base64,c3ludGhldGlj",
      );
      async function takeScreenshot() {
        await act(async () =>
          fireEvent.click(screen.getByRole("button", { name: "Screenshot" })),
        );
        expect(
          screen.getByRole("group", { name: "Screenshot controls" }),
        ).toBeTruthy();
      }
      await takeScreenshot();
      const heldSave = Promise.withResolvers<Response>();
      save.mockReturnValueOnce(heldSave.promise);
      const send = () =>
        fireEvent.click(screen.getByRole("button", { name: "Send comment" }));
      send();
      await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
      const submitted = JSON.parse(String(save.mock.lastCall?.[1]?.body));
      expect(submitted.annotation.png_base64).toBe("c3ludGhldGlj");
      if (cameraView) {
        expect(submitted.elapsed_seconds).toBe(1);
        expect(submitted.position).toEqual(point.hit.position);
        expect(submitted.annotation.view_matrix).toEqual(drawnView.view_matrix);
      }
      expect(submitted.file_attachments[0].filename).toBe("sent.pdf");
      expect(Boolean(submitted.preview_hit)).toBe(preview);
      if (!different && !unchanged)
        fireEvent.change(field, { target: { value: "Unsent follow-up only" } });
      if (changes) {
        fireEvent.click(
          screen.getByRole("button", { name: "Remove remove.pdf" }),
        );
        fireEvent.click(
          screen.getByRole("button", { name: "Remove re-add.pdf" }),
        );
        await chooseFile("re-add.pdf");
        await chooseFile("new.pdf");
      }
      if (different) {
        act(() =>
          actions.closeMobilePoint(store.getState().mobilePointSelection!),
        );
        hold();
        release();
        fireEvent.change(screen.getByRole("textbox"), {
          target: { value: "Other composer" },
        });
        await chooseFile("sent.pdf"); // same name and bytes, a different instance
      }
      const accepted = Response.json(
        {
          pin: { id: "original-pin" },
          message: {
            id: "original",
            file_attachments: submitted.file_attachments,
          },
        },
        { status: 201, headers: { ETag: '"9"' } },
      );
      if (retry || grouped) {
        await act(async () =>
          heldSave.reject(new Error("Original response lost")),
        );
        if (grouped) {
          fireEvent.click(
            screen.getByRole("button", { name: "Close annotation" }),
          );
          await takeScreenshot(); // byte-identical fresh capture
          const heldRead = Promise.withResolvers<Response>();
          checkReceipt.mockReturnValueOnce(heldRead.promise);
          const check = () =>
            fireEvent.click(
              screen.getByRole("button", { name: "Check original save" }),
            );
          check();
          await waitFor(() => expect(checkReceipt).toHaveBeenCalledOnce());
          act(() => client.setQueryData(editorSessionQueryKey, sessionB));
          await act(async () =>
            heldRead.resolve(
              Response.json(
                { id: "original-pin" },
                { headers: { ETag: '"9"' } },
              ),
            ),
          );
          expect(store.getState().mobilePointSelection?.kind).toBe("surface");
          expect(
            screen.queryByRole("button", { name: "Retry original comment" }),
          ).toBeNull();
          check(); // B can read the original key, never POST with it
        } else {
          save.mockResolvedValueOnce(accepted);
          fireEvent.click(
            await screen.findByRole("button", {
              name: "Retry original comment",
            }),
          );
        }
      } else await act(async () => heldSave.resolve(accepted));
      if (unchanged) {
        if (cameraView) {
          expect(screen.queryByRole("dialog")).toBeNull();
          expect(store.getState().mobilePointSelection).toBeNull();
          act(() =>
            actions.setPlaybackFrame({ elapsed: 2, pathPosition: 0.3 }),
          );
          act(() => actions.toggleTouchCameraLook());
          expect(store.getState().playback.elapsed).toBe(2);
          expect(store.getState().touchCameraLook).not.toBeNull();
        } else {
          expect(
            screen.getByRole("dialog", { name: "Comment pin" }),
          ).toBeTruthy();
          expect(store.getState().mobilePointSelection).toEqual({
            kind: "comment",
            id: "original-pin",
          });
        }
        expect(save).toHaveBeenCalledTimes(2);
        return;
      }
      if (different) {
        expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe(
          "Other composer",
        );
        expect(
          screen.getByRole("button", { name: "Remove sent.pdf" }),
        ).toBeTruthy();
        expect(
          screen.queryByRole("group", { name: "Screenshot controls" }),
        ).toBeNull();
        expect(store.getState().mobilePointSelection?.kind).toBe("surface");
        return;
      }
      await screen.findByText("Your unsent draft is now a reply to this pin.");
      expect(screen.getByRole("textbox")).toBe(field);
      expect(field.value).toBe("Unsent follow-up only");
      expect(
        screen.queryByRole("button", { name: "Remove sent.pdf" }),
      ).toBeNull();
      expect(
        Boolean(screen.queryByRole("group", { name: "Screenshot controls" })),
      ).toBe(grouped);
      expect(save).toHaveBeenCalledTimes(retry ? 3 : 2);
      if (retry)
        expect(save.mock.calls[2]?.[1]?.body).toBe(
          save.mock.calls[1]?.[1]?.body,
        );
      const expectedFiles = changes ? ["re-add.pdf", "new.pdf"] : [];
      save.mockResolvedValueOnce(
        Response.json(
          {
            pin: { id: "original-pin" },
            message: {
              id: "reply",
              file_attachments: expectedFiles.map(() => ({})),
            },
          },
          { status: 201, headers: { ETag: '"10"' } },
        ),
      );
      send();
      await waitFor(() => expect(save).toHaveBeenCalledTimes(retry ? 4 : 3));
      const [replyPath, req] = save.mock.lastCall!;
      expect(replyPath).toBe(
        "/api/v1/projects/mobile-point-flow/comment-pins/original-pin/thread",
      );
      expect(req?.method).toBe("POST");
      expect(
        new Headers(req?.headers).has(REVIEWED_COMMENT_SESSION_HEADER),
      ).toBe(false);
      const reply = JSON.parse(String(req?.body));
      expect(reply.text).toBe("Unsent follow-up only");
      expect(reply.client_message_id).not.toBe(submitted.client_message_id);
      expect(reply.annotation).toEqual(
        grouped ? submitted.annotation : undefined,
      );
      expect(
        reply.file_attachments?.map(
          (file: { filename: string }) => file.filename,
        ) ?? [],
      ).toEqual(expectedFiles);
      await waitFor(() =>
        expect(client.getMutationCache().getAll().at(-1)?.state.status).toBe(
          "success",
        ),
      );
      if (grouped) {
        expect(checkReceipt).toHaveBeenCalledTimes(2);
        for (const [index, [path, req]] of checkReceipt.mock.calls.entries()) {
          expect(path).toBe(
            `/api/v1/projects/mobile-point-flow/comment-pins/thread-receipts/${submitted.client_message_id}`,
          );
          expect(req?.method).toBe("GET");
          expect(
            new Headers(req?.headers).get(REVIEWED_COMMENT_SESSION_HEADER),
          ).toBe(index === 0 ? sessionA.session_id : sessionB.session_id);
        }
      } else expect(checkReceipt).not.toHaveBeenCalled();
      disconnect();
    } finally {
      act(() => {
        viewport.disconnect();
        authority();
      });
    }
    return;
  }
  const repair = draftCase.startsWith("repair ");
  const previewCase = draftCase.startsWith("preview ");
  const reviewed = draftCase.startsWith("reviewed resend ");
  if (draftCase.startsWith("fresh ") || repair || previewCase || reviewed) {
    try {
      if (previewCase) {
        fireEvent.click(screen.getByRole("button", { name: "Close" }));
        act(() =>
          actions.recordSceneReviewFrame(after, true, null, () => true),
        );
        const hit = actions.readCommentPreviewHit(
          after,
          "202cd23f-b039-44c8-beed-f77bd7faf846",
        );
        expect(hit).toBeDefined();
        hold(() => beginHold(null, hit));
        release();
      }
      const contact = store.getState().mobilePointSelection!;
      const baselineEpoch = store.getState().commentSurfaceEpoch;
      function closeAndMaybeReopen(reopen: boolean) {
        actions.closeMobilePoint(contact);
        if (reopen) actions.selectMobilePoint(contact, { restoreDraft: true });
      }
      const field = screen.getByRole("textbox", {
        name: "Comment text",
      }) as HTMLTextAreaElement;
      const original = "Original touch A";
      const edited = "Explicitly repaired A";
      const live = "Unsent live B";
      fireEvent.change(field, { target: { value: original } });
      if (repair) {
        fireEvent.keyDown(
          screen.getByRole("button", { name: "Add attachment" }),
          { key: "Enter" },
        );
        fireEvent.click(
          screen.getByRole("menuitem", { name: "Link another project" }),
        );
        fireEvent.click(
          await screen.findByRole("button", { name: "Linked project" }),
        );
        save.mockResolvedValueOnce(
          Response.json(
            {
              detail: "Linked project is unavailable",
              code: "reference_conflict",
            },
            { status: 409 },
          ),
        );
      }
      if (reviewed) {
        fireEvent.change(screen.getByLabelText("Choose comment files"), {
          target: {
            files: [
              new File(["%PDF-1.4\n"], "original.pdf", {
                type: "application/pdf",
              }),
            ],
          },
        });
        await screen.findByRole("button", { name: "Remove original.pdf" });
        save.mockRejectedValueOnce(new Error("Original response lost"));
      }
      const send = () =>
        fireEvent.click(screen.getByRole("button", { name: "Send comment" }));
      if (repair || reviewed) send();
      if (reviewed) {
        save.mockResolvedValueOnce(
          Response.json(
            { detail: "Scene revision conflict", code: "revision_conflict" },
            { status: 409 },
          ),
        );
        fireEvent.click(
          await screen.findByRole("button", { name: "Retry original comment" }),
        );
        await screen.findByRole("button", { name: "Send recovered comment" });
      }
      let repairDialog: HTMLElement | undefined;
      if (repair) {
        fireEvent.click(
          await screen.findByRole("button", {
            name: "Edit recovered comment draft",
          }),
        );
        repairDialog = screen.getByRole("dialog", {
          name: "Edit recovered comment draft",
        });
        fireEvent.click(
          within(repairDialog).getByRole("button", {
            name: "Remove project link",
          }),
        );
        fireEvent.change(within(repairDialog).getByRole("textbox"), {
          target: { value: edited },
        });
        expect(
          JSON.parse(String(save.mock.lastCall?.[1]?.body)).linked_project_id,
        ).toBe("linked");
      }

      const result = Promise.withResolvers<Response>();
      save.mockReturnValueOnce(result.promise);
      const before = save.mock.calls.length;
      const queued = draftCase.endsWith("queued ABA");
      if (queued) onlineManager.setOnline(false);
      if (repairDialog)
        fireEvent.click(
          within(repairDialog).getByRole("button", { name: "Send comment" }),
        );
      else if (reviewed)
        fireEvent.click(
          screen.getByRole("button", { name: "Send recovered comment" }),
        );
      else send();
      if (queued) {
        await waitFor(() =>
          expect(
            client.getMutationCache().getAll().at(-1)?.state.isPaused,
          ).toBe(true),
        );
        await act(async () => {
          closeAndMaybeReopen(true);
          onlineManager.setOnline(true);
        });
        await waitFor(() =>
          expect(
            client.getMutationCache().getAll().at(-1)?.state.status ===
              "error" || save.mock.calls.length > before,
          ).toBe(true),
        );
        expect(save).toHaveBeenCalledTimes(before);
        expect(checkReceipt).not.toHaveBeenCalled();
        expect(store.getState().mobilePointSelection).toBe(contact);
        expect(field.value).toBe(original);
        return;
      }
      await waitFor(() => expect(save).toHaveBeenCalledTimes(before + 1));
      const [url, init] = save.mock.lastCall!;
      const submitted = JSON.parse(String(init?.body));
      expect(submitted.text).toBe(repair ? edited : original);
      expect(init?.method).toBe("POST");
      if (previewCase)
        expect(submitted.preview_hit).toEqual({
          proposal_id: "proposal",
          revision: 1,
        });
      if (repair || reviewed) {
        expect(
          new Headers(init?.headers).get(REVIEWED_COMMENT_SESSION_HEADER),
        ).toBe("editor-session");
        expect(submitted.client_message_id).not.toBe(
          JSON.parse(String(save.mock.calls[before - 1]?.[1]?.body))
            .client_message_id,
        );
      }
      const stale = draftCase.endsWith("stale acknowledgment");
      const acknowledged = stale || draftCase.endsWith("acknowledged");
      const sameContact = draftCase.endsWith("same-contact retry");
      const closes = draftCase === "repair lost then close";
      if (closes) {
        // Lose the repaired POST first, then use the visible Close button.
        await act(async () =>
          result.reject(new Error("Repaired response lost")),
        );
        fireEvent.click(screen.getByRole("button", { name: "Close" }));
      } else {
        if (!sameContact) act(() => closeAndMaybeReopen(true));
        fireEvent.change(field, { target: { value: live } });
        if (acknowledged) {
          if (stale) {
            rememberProjectRevision(project, 10);
            checkReceipt.mockResolvedValueOnce(
              Response.json(
                { id: "original-pin" },
                { headers: { ETag: '"10"' } },
              ),
            );
          }
          await act(async () =>
            result.resolve(
              Response.json(
                {
                  pin: { id: "original-pin" },
                  message: {
                    id: "original-message",
                    text: submitted.text,
                    file_attachments: submitted.file_attachments,
                  },
                },
                { status: 201, headers: { ETag: '"9"' } },
              ),
            ),
          );
          expect(client.getMutationCache().getAll().at(-1)?.state.status).toBe(
            "success",
          );
          expect(store.getState().mobilePointSelection).toBe(contact);
          expect(screen.getByRole("textbox", { name: "Comment text" })).toBe(
            field,
          );
          expect(field.value).toBe(live);
          expect(checkReceipt).not.toHaveBeenCalled();
          if (!stale) {
            expect(
              screen.getByText("The original comment was saved."),
            ).toBeTruthy();
            return;
          }
        } else
          await act(async () =>
            result.reject(new Error("Original response lost")),
          );
      }
      expect(store.getState().commentSurfaceEpoch).toBe(baselineEpoch);
      if (sameContact) {
        save.mockResolvedValueOnce(
          Response.json(
            {
              pin: { id: "repaired-pin" },
              message: { id: "repair-message", text: submitted.text },
            },
            { status: 201, headers: { ETag: '"9"' } },
          ),
        );
        fireEvent.click(
          screen.getByRole("button", { name: "Retry original comment" }),
        );
        await waitFor(() => expect(save).toHaveBeenCalledTimes(before + 2));
        expect(save.mock.lastCall?.[0]).toBe(url);
        expect(save.mock.lastCall?.[1]?.body).toBe(init?.body);
        await waitFor(() =>
          expect(store.getState().mobilePointSelection).toEqual({
            kind: "comment",
            id: "repaired-pin",
          }),
        );
        expect(
          (
            screen.getByRole("textbox", {
              name: "Comment text",
            }) as HTMLTextAreaElement
          ).value,
        ).toBe(live);
        expect(checkReceipt).not.toHaveBeenCalled();
        return;
      }
      expect(
        screen.queryByRole("button", { name: "Retry original comment" }),
      ).toBeNull();
      fireEvent.click(
        screen.getByRole("button", { name: "Check original save" }),
      );
      await screen.findByText(
        "The original comment was saved. You can continue with a new comment.",
      );
      expect(checkReceipt).toHaveBeenCalledOnce();
      const [get, read] = checkReceipt.mock.lastCall!;
      expect(get).toBe(
        `/api/v1/projects/mobile-point-flow/comment-pins/thread-receipts/${submitted.client_message_id}`,
      );
      expect(read?.method).toBe("GET");
      expect(
        new Headers(read?.headers).get(REVIEWED_COMMENT_SESSION_HEADER),
      ).toBe("editor-session");
      expect(save).toHaveBeenCalledTimes(before + 1);
      if (!closes) {
        fireEvent.click(
          screen.getByRole("button", { name: "Continue with a new comment" }),
        );
        expect(store.getState().mobilePointSelection).toBe(contact);
        expect(field.value).toBe(live);
        expect(screen.getByText(submitted.text)).toBeTruthy();
      }
      return;
    } finally {
      act(() => {
        viewport.disconnect();
        authority();
      });
    }
  }
  const lost = Promise.withResolvers<Response>();
  save.mockReturnValueOnce(lost.promise);
  const original = "Keep the original draft";
  const newer = "Keep the newer draft";
  const editedFiles = draftCase === "edited";
  if (editedFiles) await chooseFile("submitted.pdf");
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: original },
  });
  fireEvent.click(screen.getByRole("button", { name: "Send comment" }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  const submitted = JSON.parse(String(save.mock.calls[1]?.[1]?.body));
  if (draftCase !== "unchanged") {
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: newer },
    });
    if (draftCase === "same text after edits")
      fireEvent.change(screen.getByRole("textbox"), {
        target: { value: original },
      });
  }
  if (editedFiles) {
    expect(
      submitted.file_attachments.map(
        ({ filename }: { filename: string }) => filename,
      ),
    ).toEqual(["submitted.pdf"]);
    fireEvent.click(
      screen.getByRole("button", { name: "Remove submitted.pdf" }),
    );
    await chooseFile("newer.pdf");
  }
  const oldEpoch = store.getState().commentSurfaceEpoch;
  if (
    [
      "close without hold",
      "close before lost receipt",
      "queued retry ABA",
      "same-contact retry",
    ].includes(draftCase)
  ) {
    const contact = store.getState().mobilePointSelection!;
    function close() {
      actions.closeMobilePoint(contact);
    }
    if (draftCase === "close before lost receipt") act(close);
    await act(async () => lost.reject(new Error("Original response lost")));
    expect(store.getState().heldCommentAfter).toBeNull();
    expect(store.getState().commentSurfaceEpoch).toBe(oldEpoch);
    const retry = screen.queryByRole("button", {
      name: "Retry original comment",
    });
    if (draftCase === "same-contact retry") {
      save.mockRejectedValueOnce(new Error("Exact Retry response also lost"));
      fireEvent.click(retry!);
      await waitFor(() => expect(save).toHaveBeenCalledTimes(3));
      expect(save.mock.calls[2]?.[1]?.body).toBe(save.mock.calls[1]?.[1]?.body);
      expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(
        newer,
      );
    } else {
      if (draftCase === "queued retry ABA") {
        onlineManager.setOnline(false);
        fireEvent.click(retry!);
        await waitFor(() =>
          expect(
            client
              .getMutationCache()
              .getAll()
              .some(({ state }) => state.isPaused),
          ).toBe(true),
        );
        save.mockRejectedValueOnce(
          new Error("A retired retry must not hit transport"),
        );
        await act(async () => {
          close();
          actions.selectMobilePoint(contact, { restoreDraft: true });
          onlineManager.setOnline(true);
        });
        await waitFor(() =>
          expect(client.getMutationCache().getAll().at(-1)?.state.status).toBe(
            "error",
          ),
        );
        expect(save).toHaveBeenCalledTimes(2);
        expect(store.getState().mobilePointSelection).toBe(contact);
        expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(
          newer,
        );
      } else if (draftCase === "close without hold") act(close);
      expect(
        screen.queryByRole("button", { name: "Retry original comment" }),
      ).toBeNull();
      fireEvent.click(
        screen.getByRole("button", { name: "Check original save" }),
      );
      expect(
        await screen.findByText(/The original comment was saved/),
      ).toBeTruthy();
      expect(checkReceipt.mock.calls[0]?.[0]).toContain(
        submitted.client_message_id,
      );
      expect(save).toHaveBeenCalledTimes(2);
      if (draftCase === "queued retry ABA") {
        fireEvent.click(
          screen.getByRole("button", { name: "Continue with a new comment" }),
        );
        expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(
          newer,
        );
        await act(async () =>
          fireEvent.click(screen.getByRole("button", { name: "Send comment" })),
        );
        expect(save).toHaveBeenCalledTimes(2);
      }
    }
    act(() => {
      viewport.disconnect();
      authority();
    });
    return;
  }
  act(() => {
    rememberProjectRevision(project, 9);
    base = { ...base, etag: '"9"' };
    viewport.checkCanonical();
  });
  expect(store.getState().heldCommentAfter).toBe(after);
  expect(store.getState().commentSurfaceEpoch).toBe(oldEpoch + 1);
  await act(async () => lost.reject(new Error("Original response lost")));
  expect(store.getState().heldCommentAfter).toBeNull();
  expect(
    screen.queryByRole("button", { name: "Retry original comment" }),
  ).toBeNull();
  expect(
    screen.queryByRole("button", { name: "Restore newer draft here" }),
  ).toBeNull();
  if (editedFiles) {
    fireEvent.click(
      screen.getByRole("button", { name: "Check original save" }),
    );
    expect(
      await screen.findByText(/The original comment was saved/),
    ).toBeTruthy();
    expect(checkReceipt).toHaveBeenCalledOnce();
    const [receiptUrl, receiptInit] = checkReceipt.mock.calls[0];
    expect(receiptUrl).toBe(
      `/api/v1/projects/mobile-point-flow/comment-pins/thread-receipts/${submitted.client_message_id}`,
    );
    expect(receiptInit?.method).toBe("GET");
    expect(
      new Headers(receiptInit?.headers).get(REVIEWED_COMMENT_SESSION_HEADER),
    ).toBe("editor-session");
  }
  if (draftCase === "different composer") {
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    hold();
    release();
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Unrelated live draft" },
    });
  }
  expect(save).toHaveBeenCalledTimes(2);
  fireEvent.click(
    screen.getByRole("button", { name: "Continue with a new comment" }),
  );
  expect(await screen.findAllByText(original)).toHaveLength(
    draftCase === "same text after edits" ? 2 : 1,
  );
  const keptDraft = editedFiles || draftCase === "same text after edits";
  expect(
    screen.queryByText(/Newer unsent draft kept separately/) !== null,
  ).toBe(keptDraft);
  if (draftCase === "different composer") {
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(
      "Unrelated live draft",
    );
    expect(screen.queryByText(newer)).toBeNull();
  }
  expect(save).toHaveBeenCalledTimes(2);
  if (keptDraft) {
    if (editedFiles) {
      expect(screen.getByText(newer)).toBeTruthy();
      expect(
        screen.getByRole("link", { name: "Download original submitted.pdf" }),
      ).toBeTruthy();
    }
    expect(screen.queryByRole("textbox")).toBeNull();
    hold();
    release();
    fireEvent.click(
      screen.getByRole("button", { name: "Restore newer draft here" }),
    );
    const expected = editedFiles ? newer : original;
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(
      expected,
    );
    if (editedFiles) {
      expect(
        screen.getByRole("button", { name: "Remove newer.pdf" }),
      ).toBeTruthy();
      expect(
        screen.queryByRole("button", { name: "Remove submitted.pdf" }),
      ).toBeNull();
    }
    expect(save).toHaveBeenCalledTimes(2);
    save.mockResolvedValueOnce(
      Response.json(
        {
          pin: { id: "fresh-pin" },
          message: {
            id: "fresh-message",
            file_attachments: editedFiles ? [{}] : [],
          },
        },
        { status: 201, headers: { ETag: '"10"' } },
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Send comment" }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(3));
    expect(new Headers(save.mock.calls[2]?.[1]?.headers).get("If-Match")).toBe(
      '"9"',
    );
    const fresh = JSON.parse(String(save.mock.calls[2]?.[1]?.body));
    expect(fresh.text).toBe(expected);
    expect(fresh.client_message_id).not.toBe(submitted.client_message_id);
    if (editedFiles)
      expect(
        fresh.file_attachments.map(
          ({ filename }: { filename: string }) => filename,
        ),
      ).toEqual(["newer.pdf"]);
  }
  act(() => {
    viewport.disconnect();
    authority();
  });
});
