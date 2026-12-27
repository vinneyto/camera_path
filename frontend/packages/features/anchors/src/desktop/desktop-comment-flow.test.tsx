// @vitest-environment happy-dom
import { readDesktopCommentSelection } from "@camera-path/store";
import {
  createEditorActions,
  EditorActionsProvider,
} from "@camera-path/actions";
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
import type { CommentPin, CommentThread } from "@camera-path/types/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ThreeEvent } from "@react-three/fiber";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { AnchorToolShortcut } from "../ui/anchor-tool-shortcut";
import { DesktopCommentOverlay } from "./desktop-comment-overlay";
import { DesktopCommentsScene } from "./desktop-comments-scene";

const pins: CommentPin[] = [
  {
    id: "pin-a",
    position: [-1, 0, 0],
    text: "First message",
    scene_object_id: null,
    status: "not_in_progress",
  },
  {
    id: "pin-b",
    position: [1, 0, 0],
    text: "Second message",
    scene_object_id: null,
    status: "not_in_progress",
  },
];

const mock = vi.hoisted(() => ({
  canEdit: true,
  mobile: false,
  canvas: null as HTMLCanvasElement | null,
  events: null as SceneEvents | null,
}));
vi.mock("@camera-path/api/identity/auth-provider", () => ({
  useAuth: () => ({ canEdit: mock.canEdit, userId: "editor-id" }),
}));
vi.mock("@camera-path/api/resources/use-comment-pins", () => ({
  useCommentPins: () => ({ data: { status: 200, data: pins } }),
}));
vi.mock("@camera-path/api/resources/use-comment-thread", () => ({
  useCommentThread: (pinId?: string) => {
    const pin = pins.find(({ id }) => id === pinId);
    if (!pin) return {};
    const thread: CommentThread = {
      pin,
      messages: [
        {
          id: pin.id,
          text: pin.text,
          created_at: null,
          edited_at: null,
          is_solution: false,
          author_id: null,
          attachments: [],
        },
      ],
    };
    return { data: { status: 200, data: thread } };
  },
}));
vi.mock("@camera-path/scene-runtime/viewport/use-mobile-scene", () => ({
  useMobileScene: () => mock.mobile,
}));
vi.mock("@react-three/drei", () => ({
  Html: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@camera-path/scene-runtime/three/surface-target-ring", () => ({
  SurfaceTargetRing: () => <span data-testid="placement-ring" />,
}));
vi.mock("@react-three/fiber", async (original) => ({
  ...(await original<typeof import("@react-three/fiber")>()),
  useThree: (select: (state: unknown) => unknown) =>
    select({ gl: { domElement: mock.canvas }, events: {} }),
}));

function Connect({ children }: { children: React.ReactNode }) {
  const { events } = useViewportServices();
  useEffect(() => {
    mock.events = events;
  }, [events]);
  return children;
}

const hit = {
  position: [1, 2, 3] as [number, number, number],
  normal: [0, 0, 1] as [number, number, number],
};
const press = {
  pointerId: 1,
  pointerType: "mouse",
  isPrimary: true,
  ctrlKey: true,
  metaKey: true,
};

function mount() {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Windows");
  const store = createEditorStore();
  const actions = createEditorActions(store);
  mock.canvas = document.createElement("canvas");
  document.body.append(mock.canvas);
  render(
    <EditorStoreProvider store={store}>
      <EditorActionsProvider actions={actions}>
        <QueryClientProvider client={new QueryClient()}>
          <ResourceScopeProvider projectId="project">
            <ViewportProvider>
              {mock.canEdit && <AnchorToolShortcut />}
              <Connect>
                <DesktopCommentsScene />
                <DesktopCommentOverlay />
              </Connect>
            </ViewportProvider>
          </ResourceScopeProvider>
        </QueryClientProvider>
      </EditorActionsProvider>
    </EditorStoreProvider>,
  );
  return { store, actions };
}

function surface(
  type: "pointerdown" | "pointermove" | "pointerup",
  patch: PointerEventInit = {},
) {
  const nativeEvent = new PointerEvent(type, {
    ...press,
    bubbles: true,
    ...patch,
  });
  const name = {
    pointerdown: "surfacePointerDown",
    pointermove: "surfacePointerMove",
    pointerup: "surfacePointerUp",
  } as const;
  act(() => {
    mock.canvas!.addEventListener(
      type,
      () => {
        mock.events!.emit(name[type], {
          hit,
          event: {
            nativeEvent,
            pointerId: nativeEvent.pointerId,
            clientX: nativeEvent.clientX,
            clientY: nativeEvent.clientY,
          } as unknown as ThreeEvent<PointerEvent>,
        });
      },
      { once: true },
    );
    mock.canvas!.dispatchEvent(nativeEvent);
  });
}

afterEach(() => {
  cleanup();
  mock.canvas?.remove();
  mock.canEdit = true;
  mock.mobile = false;
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

it("keeps the cursor without a ring on valid hover and opens a draft on Ctrl-click", () => {
  const { store } = mount();
  vi.spyOn(document, "elementFromPoint").mockImplementation(() => mock.canvas);
  fireEvent.keyDown(window, { key: "Control", ctrlKey: true });
  surface("pointermove");
  expect(
    document.querySelector("[data-comment-placement-cursor]:not([hidden]) svg"),
  ).not.toBeNull();
  expect(screen.queryByTestId("placement-ring")).toBeNull();
  surface("pointerdown", { buttons: 1 });
  surface("pointerup");
  fireEvent.keyUp(window, { key: "Control" });
  expect(screen.queryByTestId("placement-ring")).toBeNull();
  expect(readDesktopCommentSelection(store.getState())).toEqual({
    kind: "surface",
    hit: { ...hit, sceneObjectId: null },
  });
  expect(
    screen.getByRole("complementary", { name: "New comment" }),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Close comment" }));
  expect(readDesktopCommentSelection(store.getState())).toBeNull();
  expect(screen.queryByRole("complementary")).toBeNull();
});

it.each(["drag", "miss", "release", "cancel", "right button"])(
  "does not place a pin on %s",
  (reason) => {
    const { store } = mount();
    fireEvent.keyDown(window, { key: "Control", ctrlKey: true });
    surface("pointerdown", {
      buttons: 1,
      ...(reason === "right button" ? { button: 2, buttons: 2 } : {}),
    });
    if (reason === "drag") surface("pointermove", { buttons: 1, clientX: 24 });
    if (reason === "release") fireEvent.keyUp(window, { key: "Control" });
    if (reason === "cancel") fireEvent.pointerCancel(mock.canvas!, press);
    if (reason === "miss") {
      act(() => mock.events!.emit("surfacePointerOut", undefined));
      fireEvent.pointerUp(mock.canvas!, press);
    } else surface("pointerup", reason === "right button" ? { button: 2 } : {});
    expect(screen.queryByRole("complementary")).toBeNull();
    expect(readDesktopCommentSelection(store.getState())).toBeNull();
  },
);

it("does not place a draft on Shift-click alone", () => {
  const { store } = mount();
  fireEvent.keyDown(window, { key: "Shift", shiftKey: true });
  surface("pointerdown", {
    buttons: 1,
    ctrlKey: false,
    metaKey: false,
    shiftKey: true,
  });
  surface("pointerup", { ctrlKey: false, metaKey: false, shiftKey: true });
  expect(readDesktopCommentSelection(store.getState())).toBeNull();
});

it.each([
  ["Windows", "Control", { ctrlKey: true }],
  ["Macintosh", "Meta", { metaKey: true }],
] as const)(
  "keeps a focused draft through %s select-all and does not replace it on another modified click",
  (userAgent, key, modifier) => {
    const { store } = mount();
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(userAgent);
    fireEvent.keyDown(window, { key, ...modifier });
    surface("pointerdown", { buttons: 1 });
    surface("pointerup");
    fireEvent.keyUp(window, { key });
    const draft = readDesktopCommentSelection(store.getState());
    const panel = screen.getByRole("complementary", { name: "New comment" });
    const field = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Comment message",
    });
    field.focus();
    fireEvent.change(field, { target: { value: "Unsent draft" } });
    surface("pointermove", { shiftKey: false });

    expect(fireEvent.keyDown(field, { key, ...modifier })).toBe(true);
    expect(store.getState().tool.activeTool).toBe("comment");
    expect(screen.queryByRole("complementary", { name: "New comment" })).toBe(
      panel,
    );
    expect(document.activeElement).toBe(field);
    expect(fireEvent.keyDown(field, { key: "a", ...modifier })).toBe(true);
    fireEvent.keyUp(field, { key: "a", ...modifier });
    fireEvent.keyUp(field, { key });
    expect(store.getState().tool.activeTool).toBeNull();
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe("Unsent draft");

    const chord = { shiftKey: true, ...modifier };
    fireEvent.keyDown(field, { key, ...chord });
    surface("pointerdown", { buttons: 1, ...chord });
    surface("pointerup", chord);
    expect(readDesktopCommentSelection(store.getState())).toBe(draft);
    expect(screen.getByRole("textbox", { name: "Comment message" })).toBe(
      field,
    );
    expect(field.value).toBe("Unsent draft");
  },
);

it("selects and switches existing pins even with Shift held, without placing a draft", () => {
  const { store, actions } = mount();
  fireEvent.keyDown(window, { key: "Control", ctrlKey: true });
  fireEvent.click(
    screen.getByRole("button", { name: "Open comment: First message" }),
    { shiftKey: true },
  );
  expect(readDesktopCommentSelection(store.getState())).toEqual({
    kind: "comment",
    id: "pin-a",
  });
  expect(screen.getByText("First message")).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: "Open comment: Second message" }),
  );
  expect(readDesktopCommentSelection(store.getState())).toEqual({
    kind: "comment",
    id: "pin-b",
  });
  expect(screen.queryByText("First message")).toBeNull();
  expect(screen.getByText("Second message")).toBeTruthy();
  act(() => actions.setCameraMode("trajectory"));
  expect(screen.queryByRole("complementary")).toBeNull();
});

it("marks only the open saved pin as expanded, even when focus moves", () => {
  mount();
  const first = screen.getByRole("button", {
    name: "Open comment: First message",
  });
  const second = screen.getByRole("button", {
    name: "Open comment: Second message",
  });

  first.focus();
  expect(screen.queryAllByRole("button", { expanded: true })).toEqual([]);
  fireEvent.click(first);
  const field = screen.getByRole("textbox", { name: "Comment message" });
  field.focus();
  expect(document.activeElement).toBe(field);
  expect(screen.getAllByRole("button", { expanded: true })).toEqual([first]);

  fireEvent.click(second);
  expect(screen.getAllByRole("button", { expanded: true })).toEqual([second]);
  fireEvent.click(screen.getByRole("button", { name: "Close comment" }));
  expect(screen.queryAllByRole("button", { expanded: true })).toEqual([]);
});

it("starts a new draft from an existing thread and ignores a late completion after closing it", () => {
  const { store, actions } = mount();
  fireEvent.click(
    screen.getByRole("button", { name: "Open comment: First message" }),
  );
  fireEvent.keyDown(window, { key: "Control", ctrlKey: true });
  surface("pointerdown", { buttons: 1 });
  surface("pointerup");
  const draft = readDesktopCommentSelection(store.getState());
  expect(draft?.kind).toBe("surface");
  expect(screen.queryAllByRole("button", { expanded: true })).toEqual([]);
  if (draft?.kind !== "surface") throw Error("Missing draft");
  fireEvent.click(screen.getByRole("button", { name: "Close comment" }));
  fireEvent.click(
    screen.getByRole("button", { name: "Open comment: Second message" }),
  );
  act(() => actions.completeDesktopComment(draft, "saved"));
  expect(readDesktopCommentSelection(store.getState())).toEqual({
    kind: "comment",
    id: "pin-b",
  });
});

it("keeps the active comment when its composer uses native typing modifiers", () => {
  const { store } = mount();
  fireEvent.click(
    screen.getByRole("button", { name: "Open comment: First message" }),
  );
  const field = screen.getByRole("textbox", { name: "Comment message" });
  field.focus();
  const apple = /Macintosh|Mac OS|iPhone|iPad|iPod/.test(navigator.userAgent);
  fireEvent.keyDown(field, { key: "Shift", shiftKey: true });
  expect(store.getState().tool.activeTool).toBeNull();
  fireEvent.keyDown(field, {
    key: apple ? "Meta" : "Control",
    metaKey: apple,
    ctrlKey: !apple,
  });
  expect(store.getState().tool.activeTool).toBeNull();
  expect(readDesktopCommentSelection(store.getState())).toEqual({
    kind: "comment",
    id: "pin-a",
  });
});

it.each(["mobile", "guest"])(
  "does not arm desktop placement for a %s",
  (context) => {
    mock.mobile = context === "mobile";
    mock.canEdit = context !== "guest";
    const { store } = mount();
    fireEvent.keyDown(window, { key: "Control", ctrlKey: true });
    surface("pointerdown", { buttons: 1 });
    surface("pointerup");
    expect(readDesktopCommentSelection(store.getState())).toBeNull();
    expect(screen.queryByTestId("placement-ring")).toBeNull();
  },
);

it.each([
  ["pointer", "Escape", true],
  ["pointer", "Close", true],
  ["keyboard", "Escape", false],
  ["keyboard", "Close", false],
] as const)(
  "restores %s marker focus after %s without confusing it with selection",
  (activation, dismissal, suppressRing) => {
    const { store } = mount();
    const marker = screen.getByRole("button", {
      name: "Open comment: First message",
    });
    const detail = activation === "pointer" ? 1 : 0;
    marker.focus();
    fireEvent.click(marker, { detail });
    const field = screen.getByRole("textbox", { name: "Comment message" });
    field.focus();
    expect(marker.getAttribute("aria-expanded")).toBe("true");
    if (dismissal === "Escape") {
      fireEvent.keyDown(field, { key: "Escape" });
    } else {
      const close = screen.getByRole("button", { name: "Close comment" });
      close.focus();
      fireEvent.click(close, { detail });
    }
    expect(readDesktopCommentSelection(store.getState())).toBeNull();
    expect(marker.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(marker);
    expect(marker.hasAttribute("data-pointer-focus-return")).toBe(suppressRing);
    fireEvent.keyDown(marker, { key: "Tab" });
    expect(marker.hasAttribute("data-pointer-focus-return")).toBe(false);
  },
);

it("cancels the placement tool before closing the saved selection", () => {
  const { store, actions } = mount();
  fireEvent.click(
    screen.getByRole("button", { name: "Open comment: First message" }),
  );
  const selected = store.getState().sceneInteraction.selectedTarget;
  act(() => actions.setActiveTool("comment"));
  const field = screen.getByRole("textbox", { name: "Comment message" });
  fireEvent.keyDown(field, { key: "Escape" });
  expect(store.getState().tool.activeTool).toBeNull();
  expect(store.getState().sceneInteraction.selectedTarget).toBe(selected);
  fireEvent.keyDown(field, { key: "Escape" });
  expect(store.getState().sceneInteraction.selectedTarget).toBeNull();
});
