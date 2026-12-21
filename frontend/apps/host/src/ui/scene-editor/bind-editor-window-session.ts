import type { EditorStoreApi } from "@camera-path/store/editor-store";
import {
  createEditorWindowSession,
  type EditorWindowPorts,
} from "./create-editor-window-session";

/** Rotate the handle on renderer connection, loss and restoration, even inside the same host. */
export function bindEditorWindowSession(
  target: Pick<Window, "editor">,
  ports: Omit<EditorWindowPorts, "isCurrent">,
  store: EditorStoreApi,
) {
  let revoke: (() => void) | undefined;
  let connected = false;
  function bind() {
    revoke?.();
    const state = store.getState();
    const epoch = state.sceneWriteEpoch;
    revoke =
      !state.sceneReview && (connected || ports.getError())
        ? createEditorWindowSession(target, {
            ...ports,
            isCurrent: () => {
              const current = store.getState();
              return !current.sceneReview && current.sceneWriteEpoch === epoch;
            },
          })
        : undefined;
  }
  const stopRenderer = ports.frameCapture.observeRendererSession((active) => {
    connected = active;
    bind();
  });
  // Retire handles and pending frame promises on the intent transition itself.
  const stopReview = store.subscribe((state, previous) => {
    if (state.sceneWriteEpoch !== previous.sceneWriteEpoch) bind();
  });
  return () => {
    stopReview();
    stopRenderer();
    revoke?.();
  };
}
