// @vitest-environment happy-dom

import {
  createEditorActions,
  EditorActionsProvider,
} from "@camera-path/actions";
import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  ViewportProvider,
  useViewportServices,
} from "@camera-path/scene-runtime/viewport/viewport-provider";
import type { SceneEvents } from "@camera-path/scene-runtime/viewport/scene-events";
import {
  createEditorStore,
  EditorStoreProvider,
  ResourceScopeProvider,
} from "@camera-path/store";
import type { MobilePointSelection } from "@camera-path/types/editor-state";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useEffect } from "react";
import type { ThreeEvent } from "@react-three/fiber";
import { afterEach, expect, it, vi } from "vitest";
import { MobilePointOverlay } from "./mobile-point-overlay";
import { MobilePointsScene } from "./mobile-points-scene";

const scene = vi.hoisted(() => ({
  canvas: null as HTMLCanvasElement | null,
  events: null as SceneEvents | null,
  save: vi.fn(),
}));

vi.mock("@camera-path/actions", async (original) => ({
  ...(await original<typeof import("@camera-path/actions")>()),
  useSceneObjectActionMutation: () => ({}),
}));
vi.mock(
  "@camera-path/actions/mutations/comment-pins/use-submit-comment-thread-message",
  () => ({
    useSubmitCommentThreadMessage: () => ({ submit: scene.save }),
  }),
);
vi.mock(
  "@camera-path/actions/mutations/comment-pins/use-comment-pin-mutation",
  () => ({
    useCommentPinMutation: () => ({}),
  }),
);
vi.mock("@camera-path/api/resources/use-comment-thread", () => ({
  useCommentThread: () => ({}),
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
  const { events } = useViewportServices();
  useEffect(() => {
    scene.events = events;
  }, [events]);
  return null;
}

const point = {
  kind: "surface",
  modelId: "model",
  hit: { position: [1, 2, 3], normal: [0, 1, 0] },
} satisfies Extract<MobilePointSelection, { kind: "surface" }>;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  scene.canvas?.remove();
  scene.events = null;
  vi.useRealTimers();
});

it("opens directly, closes without writing, and allows repeated placement after saving", async () => {
  const store = createEditorStore();
  const client = new QueryClient();
  client.setQueryData(editorSessionQueryKey, {
    user_id: "editor-id",
    username: "editor@example.test",
  });
  scene.save.mockResolvedValue({ pin: { id: "new-pin" } });
  const actions = createEditorActions(store);
  const canvas = document.createElement("canvas");
  document.body.append(canvas);
  scene.canvas = canvas;
  const touch = { pointerId: 2, pointerType: "touch", isPrimary: true };
  function beginHold() {
    const event = new PointerEvent("pointerdown", { ...touch, bubbles: true });
    canvas.dispatchEvent(event);
    scene.events!.emit("surfacePointerDown", {
      hit: {
        ...point.hit,
        sceneObjectId: point.modelId ?? undefined,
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
  function hold() {
    vi.useFakeTimers();
    act(() => {
      beginHold();
      vi.advanceTimersByTime(500);
    });
    vi.useRealTimers();
  }
  render(
    <QueryClientProvider client={client}>
      <ResourceScopeProvider projectId="mobile-point-flow">
        <EditorStoreProvider store={store}>
          <EditorActionsProvider actions={actions}>
            <ViewportProvider>
              <MobilePointsScene />
              <MobilePointOverlay />
              <ConnectEvents />
            </ViewportProvider>
          </EditorActionsProvider>
        </EditorStoreProvider>
      </ResourceScopeProvider>
    </QueryClientProvider>,
  );

  expect(store.getState().tool.activeTool).toBeNull();
  expect(screen.queryByRole("button", { name: "Place point" })).toBeNull();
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

  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(screen.queryByTestId("surface-marker")).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(scene.save).not.toHaveBeenCalled();

  hold();
  release();
  expect(document.activeElement).toBe(screen.getByRole("textbox"));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Test" } });
  fireEvent.click(screen.getByRole("button", { name: "Send comment" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(scene.save).toHaveBeenCalledExactlyOnceWith(
    {
      kind: "create",
      body: {
        position: [1, 2, 3],
        text: "Test",
        scene_object_id: "model",
        client_message_id: expect.any(String),
      },
    },
    expect.any(Function),
  );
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
});
