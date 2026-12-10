// @vitest-environment happy-dom

import {
  createEditorActions,
  EditorActionsProvider,
} from "@camera-path/actions";
import {
  ViewportProvider,
  useViewportPointSheet,
} from "@camera-path/scene-runtime/viewport/viewport-provider";
import { createEditorStore, EditorStoreProvider } from "@camera-path/store";
import type { MobilePointSelection } from "@camera-path/types/editor-state";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MobilePlacementControl } from "./mobile-placement-control";
import { MobilePointOverlay } from "./mobile-point-overlay";
import { MobilePointsScene } from "./mobile-points-scene";

const scene = vi.hoisted(() => ({
  hold: undefined as ((point: MobilePointSelection) => void) | undefined,
  save: vi.fn(),
}));

vi.mock("@camera-path/actions", async (original) => ({
  ...(await original<typeof import("@camera-path/actions")>()),
  useAddAnchorMutation: () => ({}),
  useSceneObjectActionMutation: () => ({}),
}));
vi.mock(
  "@camera-path/actions/mutations/comment-pins/use-comment-pin-mutation",
  () => ({
    useCommentPinMutation: () => ({ mutateAsync: scene.save }),
  }),
);
vi.mock("@camera-path/api/identity/auth-provider", () => ({
  useAuth: () => ({ canEdit: true }),
}));
vi.mock("@camera-path/api/resources", () => ({
  useAnchors: () => ({ data: { data: [] } }),
  useSceneModels: () => ({ data: { data: [{ id: "model", name: "Chair" }] } }),
}));
vi.mock("@camera-path/api/resources/use-comment-pins", () => ({
  useCommentPins: () => ({ data: { status: 200, data: [] } }),
}));
vi.mock("@camera-path/scene-runtime/viewport/use-mobile-scene", () => ({
  useMobileScene: () => true,
}));
vi.mock("./use-mobile-point-gesture", () => ({
  useMobilePointGesture: (enabled: boolean, hold: typeof scene.hold) => {
    scene.hold = enabled ? hold : undefined;
  },
}));
vi.mock("./mobile-point-marker", () => ({
  MobilePointMarker: () => <span data-testid="surface-marker" />,
}));

function SheetMeasurement() {
  const value = useViewportPointSheet();
  return (
    <output data-testid="sheet-measurement">{value?.top ?? "clear"}</output>
  );
}

const point: MobilePointSelection = {
  kind: "surface",
  modelId: "model",
  hit: { position: [1, 2, 3], normal: [0, 1, 0] },
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it("shares placement, selection and measured sheet lifetime across the toolbar, scene and overlay", async () => {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  render(
    <EditorStoreProvider store={store}>
      <EditorActionsProvider actions={actions}>
        <ViewportProvider>
          <MobilePlacementControl />
          <MobilePointsScene />
          <MobilePointOverlay />
          <SheetMeasurement />
        </ViewportProvider>
      </EditorActionsProvider>
    </EditorStoreProvider>,
  );

  fireEvent.click(screen.getByRole("button", { name: "Place point" }));
  expect(store.getState().tool.activeTool).toBe("mobile-point");
  act(() => scene.hold!(point));
  expect(screen.getByTestId("surface-marker")).toBeTruthy();
  expect(screen.getByRole("dialog", { name: "Chair" })).toBeTruthy();
  expect(screen.getByTestId("sheet-measurement").textContent).not.toBe("clear");

  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(screen.queryByTestId("surface-marker")).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByTestId("sheet-measurement").textContent).toBe("clear");

  act(() => scene.hold!(point));
  fireEvent.click(screen.getByRole("button", { name: "Add comment" }));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Test" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(scene.save).toHaveBeenCalledExactlyOnceWith({
    kind: "create",
    position: [1, 2, 3],
    text: "Test",
  });
  expect(screen.getByRole("button", { name: "Done" })).toBeTruthy();

  const pendingHold = scene.hold!;
  act(() => pendingHold(point));
  act(() => actions.setActiveTool("anchor"));
  expect(store.getState().mobilePointSelection).toBeNull();
  expect(screen.queryByTestId("surface-marker")).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
  expect(screen.getByTestId("sheet-measurement").textContent).toBe("clear");
  act(() => pendingHold(point));
  expect(screen.queryByRole("dialog")).toBeNull();

  act(() => actions.setActiveTool(null));
  fireEvent.click(screen.getByRole("button", { name: "Place point" }));
  act(() => scene.hold!(point));
  fireEvent.click(screen.getByRole("button", { name: "Done" }));
  expect(store.getState().tool.activeTool).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
});
