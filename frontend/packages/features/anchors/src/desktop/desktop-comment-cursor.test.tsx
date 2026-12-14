// @vitest-environment happy-dom
import {
  createEditorActions,
  EditorActionsProvider,
} from "@camera-path/actions";
import { ViewportProvider } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { createEditorStore, EditorStoreProvider } from "@camera-path/store";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AnchorToolShortcut } from "../ui/anchor-tool-shortcut";
import { DesktopCommentsScene } from "./desktop-comments-scene";

const viewport = vi.hoisted(() => ({
  canvas: null as HTMLCanvasElement | null,
  canEdit: true,
  mobile: false,
}));
vi.mock("@camera-path/api/identity/auth-provider", () => ({
  useAuth: () => ({ canEdit: viewport.canEdit }),
}));
vi.mock("@camera-path/api/resources/use-comment-pins", () => ({
  useCommentPins: () => ({ data: { status: 200, data: [] } }),
}));
vi.mock("@camera-path/scene-runtime/viewport/use-mobile-scene", () => ({
  useMobileScene: () => viewport.mobile,
}));
vi.mock("@camera-path/scene-runtime/three/surface-target-ring", () => ({
  SurfaceTargetRing: () => <span data-testid="placement-ring" />,
}));
vi.mock("@react-three/fiber", async (original) => ({
  ...(await original<typeof import("@react-three/fiber")>()),
  useThree: (select: (state: unknown) => unknown) =>
    select({ gl: { domElement: viewport.canvas }, events: {} }),
}));

let pointerListener: AbortController | undefined;

afterEach(() => {
  cleanup();
  pointerListener?.abort();
  viewport.canvas?.remove();
  viewport.canEdit = true;
  viewport.mobile = false;
  vi.restoreAllMocks();
});

const mouse = { pointerType: "mouse", isPrimary: true };
const shift = { key: "Shift", shiftKey: true };

function mount() {
  const canvas = document.body.appendChild(document.createElement("canvas"));
  let pointerTarget: Element | null = null;
  function rememberTarget(event: PointerEvent) {
    pointerTarget = event.target as Element;
  }
  const hit = vi
    .spyOn(document, "elementFromPoint")
    .mockImplementation(() => pointerTarget);
  pointerListener = new AbortController();
  window.addEventListener("pointermove", rememberTarget, {
    capture: true,
    signal: pointerListener.signal,
  });
  viewport.canvas = canvas;
  const store = createEditorStore();
  const actions = createEditorActions(store);
  render(
    <EditorStoreProvider store={store}>
      <EditorActionsProvider actions={actions}>
        <ViewportProvider>
          {viewport.canEdit && <AnchorToolShortcut />}
          <DesktopCommentsScene />
          <textarea aria-label="Sibling overlay" />
        </ViewportProvider>
      </EditorActionsProvider>
    </EditorStoreProvider>,
  );
  return { canvas, overlay: screen.getByRole("textbox"), actions, store, hit };
}

function cursor() {
  return document.querySelector<HTMLElement>(
    "[data-comment-placement-cursor]:not([hidden])",
  );
}

function expectCursorAt(x: number, y: number) {
  const glyph = cursor();
  expect(glyph).not.toBeNull();
  expect(glyph?.style.left).toBe(`${x}px`);
  expect(glyph?.style.top).toBe(`${y}px`);
}

it("shows a non-interactive pin at a stationary canvas pointer even without a surface hit", () => {
  const { canvas, overlay, store } = mount();
  overlay.focus();
  fireEvent.pointerMove(canvas, { ...mouse, clientX: 120, clientY: 72 });
  expect(cursor()).toBeNull();

  fireEvent.keyDown(overlay, shift);
  expect(store.getState().tool.activeTool).toBe("comment");
  expect(document.activeElement).toBe(overlay);
  expectCursorAt(120, 72);
  expect(cursor()?.getAttribute("aria-hidden")).toBe("true");
  expect(cursor()?.style.pointerEvents).toBe("none");
  expect(cursor()?.querySelector("svg")).not.toBeNull();
  expect(screen.queryByTestId("placement-ring")).toBeNull();

  fireEvent.keyUp(overlay, { key: "Shift" });
  expect(cursor()).toBeNull();
});

it.each(["mouse", "pen"])(
  "follows a primary %s onto and off the canvas",
  (pointerType) => {
    const { canvas, overlay } = mount();
    const hover = { ...mouse, pointerType, shiftKey: true };
    overlay.focus();
    fireEvent.pointerMove(overlay, { ...mouse, pointerType });
    fireEvent.keyDown(overlay, shift);
    expect(cursor()).toBeNull();

    fireEvent.pointerMove(canvas, { ...hover, clientX: 7, clientY: 42 });
    expectCursorAt(7, 42);
    fireEvent.pointerMove(canvas, { ...hover, clientX: 32, clientY: 60 });
    expectCursorAt(32, 60);
    fireEvent.pointerMove(overlay, hover);
    expect(cursor()).toBeNull();

    fireEvent.pointerMove(canvas, hover);
    expectCursorAt(0, 0);
    fireEvent.pointerLeave(document.documentElement, hover);
    expect(cursor()).toBeNull();
  },
);

it.each(["Escape", "blur"])(
  "hides on %s and stays hidden for that Shift hold",
  (reason) => {
    const { canvas } = mount();
    fireEvent.pointerMove(canvas, mouse);
    fireEvent.keyDown(window, shift);
    expectCursorAt(0, 0);

    if (reason === "blur") fireEvent.blur(window);
    else fireEvent.keyDown(window, { ...shift, key: reason });
    expect(cursor()).toBeNull();
    fireEvent.pointerMove(canvas, { ...mouse, shiftKey: true });
    expect(cursor()).toBeNull();
  },
);

it.each([
  ["Windows", "Control", { ctrlKey: true }],
  ["Macintosh", "Meta", { metaKey: true }],
] as const)(
  "yields to the %s anchor shortcut while Shift is held",
  (platform, key, chord) => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(platform);
    const { canvas, store } = mount();
    fireEvent.pointerMove(canvas, mouse);
    fireEvent.keyDown(window, shift);
    expectCursorAt(0, 0);

    fireEvent.keyDown(window, { ...shift, key, ...chord });
    expect(store.getState().tool.activeTool).toBe("anchor");
    expect(cursor()).toBeNull();
    fireEvent.pointerMove(canvas, {
      ...mouse,
      ...chord,
      shiftKey: true,
      clientX: 55,
    });
    expect(cursor()).toBeNull();

    fireEvent.keyUp(window, { ...shift, key });
    expectCursorAt(55, 0);
  },
);

it.each([
  ["Windows", "Control", { ctrlKey: true }],
  ["Macintosh", "Meta", { metaKey: true }],
] as const)(
  "does not show the pin when returning to the canvas with the %s anchor chord",
  (platform, key, chord) => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(platform);
    const { canvas, overlay } = mount();
    overlay.focus();
    fireEvent.pointerMove(canvas, mouse);
    fireEvent.keyDown(overlay, shift);
    expectCursorAt(0, 0);

    fireEvent.pointerMove(overlay, { ...mouse, shiftKey: true });
    fireEvent.keyDown(overlay, { ...shift, key, ...chord });
    fireEvent.pointerMove(canvas, { ...mouse, shiftKey: true, ...chord });
    expect(cursor()).toBeNull();

    fireEvent.keyUp(overlay, { ...shift, key });
    expectCursorAt(0, 0);
  },
);

it("updates when an overlay covers or exposes a stationary pointer", async () => {
  const { canvas, overlay, hit } = mount();
  overlay.focus();
  fireEvent.pointerMove(canvas, { ...mouse, clientX: 48, clientY: 72 });
  fireEvent.keyDown(overlay, shift);
  expectCursorAt(48, 72);
  hit.mockReturnValue(overlay);
  await waitFor(() => expect(cursor()).toBeNull());
  hit.mockReturnValue(canvas);
  await waitFor(() => expectCursorAt(48, 72));
});

it("arms after the anchor modifier is released on a stationary canvas pointer", () => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Windows");
  const { canvas, overlay } = mount();
  overlay.focus();
  fireEvent.pointerMove(overlay, mouse);
  fireEvent.keyDown(overlay, shift);
  fireEvent.keyDown(overlay, { key: "Control", shiftKey: true, ctrlKey: true });
  fireEvent.pointerMove(canvas, { ...mouse, shiftKey: true, ctrlKey: true });
  expect(cursor()).toBeNull();
  fireEvent.keyUp(overlay, { key: "Control", shiftKey: true });
  expectCursorAt(0, 0);
});

it.each(["mobile", "read-only"])("does not show the glyph in %s", (mode) => {
  viewport.canEdit = mode !== "read-only";
  viewport.mobile = mode === "mobile";
  const { actions, canvas } = mount();
  act(() => actions.setActiveTool("comment"));
  fireEvent.pointerMove(canvas, { ...mouse, shiftKey: true });
  expect(cursor()).toBeNull();
});
