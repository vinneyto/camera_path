// @vitest-environment happy-dom
import { act, cleanup, fireEvent, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createEditorStore, EditorStoreProvider } from "@camera-path/store";
import {
  createEditorActions,
  EditorActionsProvider,
} from "@camera-path/actions";
import { useAnchorToolShortcut } from "./use-anchor-tool-shortcut";
import { getAnchorToolModifier } from "../lib/get-anchor-tool-modifier";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("reads current tool through its selector without resetting the active tool on each update", () => {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const { unmount } = renderHook(useAnchorToolShortcut, {
    wrapper: ({ children }) => (
      <EditorStoreProvider store={store}>
        <EditorActionsProvider actions={actions}>
          {children}
        </EditorActionsProvider>
      </EditorStoreProvider>
    ),
  });
  const key = getAnchorToolModifier({ ctrlKey: false, metaKey: false }).key;
  fireEvent.keyDown(window, { key });
  expect(store.getState().tool.activeTool).toBe("anchor");
  fireEvent.keyUp(window, { key });
  expect(store.getState().tool.activeTool).toBeNull();
  for (const activeTool of ["cloud", "anchor-height"] as const) {
    act(() => actions.setActiveTool(activeTool));
    fireEvent.keyDown(window, { key });
    fireEvent.keyUp(window, { key });
    expect(store.getState().tool.activeTool).toBe(activeTool);
  }
  fireEvent.keyDown(window, { key: "Escape" });
  expect(store.getState().tool.activeTool).toBeNull();
  act(() => actions.setActiveTool("anchor"));
  fireEvent.blur(window);
  expect(store.getState().tool.activeTool).toBeNull();
  act(() => actions.setActiveTool("anchor"));
  unmount();
  expect(store.getState().tool.activeTool).toBeNull();
  fireEvent.keyDown(window, { key });
  expect(store.getState().tool.activeTool).toBeNull();
});

it.each([
  ["Windows", "Control", { ctrlKey: true }],
  ["Macintosh", "Meta", { metaKey: true }],
] as const)(
  "routes %s placement modifiers by the hovered scene, not retained textarea focus",
  (userAgent, key, modifier) => {
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(userAgent);
    const store = createEditorStore();
    const actions = createEditorActions(store);
    const canvas = document.body.appendChild(document.createElement("canvas"));
    const chat = document.body.appendChild(document.createElement("textarea"));
    try {
      renderHook(() => useAnchorToolShortcut(canvas), {
        wrapper: ({ children }) => (
          <EditorStoreProvider store={store}>
            <EditorActionsProvider actions={actions}>
              {children}
            </EditorActionsProvider>
          </EditorStoreProvider>
        ),
      });
      chat.focus();
      fireEvent.pointerMove(chat, { pointerType: "mouse", isPrimary: true });
      expect(fireEvent.keyDown(chat, { key, ...modifier })).toBe(true);
      expect(fireEvent.keyDown(chat, { key: "a", ...modifier })).toBe(true);
      expect(store.getState().tool.activeTool).toBeNull();
      fireEvent.keyUp(chat, { key });

      fireEvent.pointerMove(canvas, { pointerType: "mouse", isPrimary: true });
      expect(document.activeElement).toBe(chat);
      fireEvent.keyDown(chat, { key, ...modifier });
      expect(store.getState().tool.activeTool).toBe("anchor");
      fireEvent.keyUp(chat, { key });
      expect(store.getState().tool.activeTool).toBeNull();

      fireEvent.keyDown(chat, { key: "Shift", shiftKey: true });
      expect(store.getState().tool.activeTool).toBe("comment");
      fireEvent.keyDown(chat, { key, ...modifier, shiftKey: true });
      expect(store.getState().tool.activeTool).toBe("anchor");
      fireEvent.keyUp(chat, { key, shiftKey: true });
      expect(store.getState().tool.activeTool).toBe("comment");
      fireEvent.keyUp(chat, { key: "Shift" });
      expect(store.getState().tool.activeTool).toBeNull();

      fireEvent.pointerMove(chat, { pointerType: "mouse", isPrimary: true });
      fireEvent.keyDown(chat, { key, ...modifier });
      fireEvent.keyDown(chat, { key: "Shift", shiftKey: true });
      expect(store.getState().tool.activeTool).toBeNull();
    } finally {
      chat.remove();
      canvas.remove();
    }
  },
);
