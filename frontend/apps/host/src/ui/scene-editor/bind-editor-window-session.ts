import type { EditorStoreApi } from "@camera-path/store";
import {
  createEditorWindowSession,
  type EditorWindowPorts,
} from "./create-editor-window-session";

/** Rotate handles on renderer transitions and when leaving read-only history. */
export function bindEditorWindowSession(
  target: Pick<Window, "editor">,
  ports: EditorWindowPorts,
  store: EditorStoreApi,
) {
  let revoke: (() => void) | undefined;
  let connected = false;
  function rotate() {
    revoke?.();
    revoke =
      !store.getState().commentScenePreview && (connected || ports.getError())
        ? createEditorWindowSession(target, ports)
        : undefined;
  }
  const stopPreview = store.subscribe((state, previous) => {
    if (
      Boolean(state.commentScenePreview) ===
      Boolean(previous.commentScenePreview)
    )
      return;
    // Revoke in the store transition, not a render/effect: even synchronous
    // entry followed by exit must retire every retained pre-preview operation.
    ports.frameCapture.recordView(undefined);
    rotate();
  });
  const stopRenderer = ports.frameCapture.observeRendererSession((value) => {
    connected = value;
    rotate();
  });
  return () => {
    stopPreview();
    stopRenderer();
    revoke?.();
  };
}
