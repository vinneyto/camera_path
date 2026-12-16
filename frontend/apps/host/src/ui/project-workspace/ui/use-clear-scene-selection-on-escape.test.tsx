// @vitest-environment happy-dom
import {
  createEditorActions,
  EditorActionsProvider,
} from "@camera-path/actions";
import {
  createEditorStore,
  EditorStoreProvider,
  useSceneInteraction,
} from "@camera-path/store";
import {
  ViewportProvider,
  useViewportServices,
} from "@camera-path/scene-runtime/viewport/viewport-provider";
import { Modal } from "@camera-path/ui-kit";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { useClearSceneSelectionOnEscape } from "./use-clear-scene-selection-on-escape";

const device = vi.hoisted(() => ({ mobile: false }));
vi.mock("@camera-path/scene-runtime/viewport/use-mobile-scene", () => ({
  useMobileScene: () => device.mobile,
}));

function TestEditor({
  actions,
}: {
  actions: ReturnType<typeof createEditorActions>;
}) {
  useClearSceneSelectionOnEscape();
  const { selectedObjectId } = useSceneInteraction();
  const { openMenu } = useViewportServices();
  const [modal, setModal] = useState(false);
  return (
    <>
      <button onClick={() => actions.selectObject({ id: "mesh" })}>
        Scene mesh
      </button>
      <button onClick={() => actions.selectObject({ id: "light" })}>
        List light
      </button>
      <button
        onClick={() =>
          openMenu([{ label: "Menu action", onSelect: () => {} }], {
            x: 0,
            y: 0,
          })
        }
      >
        Menu
      </button>
      <Modal
        open={modal}
        onOpenChange={setModal}
        title="Editor modal"
        trigger={<button>Modal</button>}
      >
        <button>Modal control</button>
      </Modal>
      {selectedObjectId && <span>Transform controls: {selectedObjectId}</span>}
    </>
  );
}

function setup() {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  render(
    <EditorStoreProvider store={store}>
      <EditorActionsProvider actions={actions}>
        <ViewportProvider>
          <TestEditor actions={actions} />
        </ViewportProvider>
      </EditorActionsProvider>
    </EditorStoreProvider>,
  );
  return { store, actions };
}

afterEach(() => {
  cleanup();
  device.mobile = false;
});

it("clears objects selected through either caller, and preserves a later comment target", () => {
  const { store, actions } = setup();
  const selected = () => store.getState().sceneInteraction.selectedTarget;
  for (const [label, id] of [
    ["Scene mesh", "mesh"],
    ["List light", "light"],
  ]) {
    const trigger = screen.getByRole("button", { name: label });
    fireEvent.click(trigger);
    expect(selected()).toEqual({ kind: "object", id });
    expect(screen.getByText(`Transform controls: ${id}`)).toBeTruthy();
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(selected()).toBeNull();
    expect(screen.queryByText(/Transform controls/)).toBeNull();
  }
  const empty = store.getState();
  fireEvent.keyDown(window, { key: "Escape" });
  expect(store.getState()).toBe(empty);
  act(() =>
    actions.selectSceneTarget({ target: { kind: "comment", id: "pin" } }),
  );
  // The actual desktop panel (covered by desktop-comment-flow) owns closing
  // a saved thread, including returning focus; the fallback must not race it.
  fireEvent.keyDown(window, { key: "Escape" });
  expect(selected()).toEqual({ kind: "comment", id: "pin" });
  const comment = selected();
  if (comment?.kind !== "comment") throw Error("Comment was lost");
  act(() => actions.closeDesktopComment(comment));
  expect(selected()).toBeNull();
  act(() => actions.selectObject({ id: "mesh" }));
  fireEvent.keyDown(window, { key: "Escape" });
  expect(selected()).toBeNull();
});

it("consumes a menu or modal before clearing the underlying selection", () => {
  const { store } = setup();
  fireEvent.click(screen.getByRole("button", { name: "Scene mesh" }));
  const selected = store.getState().sceneInteraction.selectedTarget;
  fireEvent.click(screen.getByRole("button", { name: "Menu" }));
  fireEvent.keyDown(screen.getByRole("menuitem"), { key: "Escape" });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(store.getState().sceneInteraction.selectedTarget).toBe(selected);

  fireEvent.click(screen.getByRole("button", { name: "Modal" }));
  fireEvent.keyDown(screen.getByRole("button", { name: "Modal control" }), {
    key: "Escape",
  });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(store.getState().sceneInteraction.selectedTarget).toBe(selected);
  fireEvent.keyDown(window, { key: "Escape", repeat: true });
  expect(store.getState().sceneInteraction.selectedTarget).toBe(selected);
  fireEvent.keyDown(window, { key: "Escape" });
  expect(store.getState().sceneInteraction.selectedTarget).toBeNull();
});

it("yields to consumed events, active tools, drafts and mobile", () => {
  const { store, actions } = setup();
  act(() => actions.selectObject({ id: "mesh" }));
  const selected = store.getState().sceneInteraction.selectedTarget;
  const escape = new KeyboardEvent("keydown", {
    key: "Escape",
    cancelable: true,
  });
  escape.preventDefault();
  act(() => window.dispatchEvent(escape));
  expect(store.getState().sceneInteraction.selectedTarget).toBe(selected);
  act(() => actions.setActiveTool("object-transform"));
  fireEvent.keyDown(window, { key: "Escape" });
  expect(store.getState().sceneInteraction.selectedTarget).toBe(selected);
  act(() => {
    actions.setActiveTool("comment");
    actions.selectDesktopComment({
      kind: "surface",
      hit: { position: [0, 0, 0], normal: [0, 1, 0], sceneObjectId: "mesh" },
    });
    actions.setActiveTool(null);
  });
  const draft = store.getState().desktopCommentDraft!;
  fireEvent.keyDown(window, { key: "Escape" });
  expect(store.getState().desktopCommentDraft).toBe(draft);
  expect(store.getState().sceneInteraction.selectedTarget).toBe(selected);
  act(() => actions.closeDesktopComment(draft));
  fireEvent.keyDown(window, { key: "Escape" });
  expect(store.getState().sceneInteraction.selectedTarget).toBeNull();
});

it("leaves mobile selection behavior unchanged", () => {
  device.mobile = true;
  const { store, actions } = setup();
  act(() => actions.selectObject({ id: "mesh" }));
  fireEvent.keyDown(window, { key: "Escape" });
  expect(store.getState().sceneInteraction.selectedTarget).toEqual({
    kind: "object",
    id: "mesh",
  });
});
