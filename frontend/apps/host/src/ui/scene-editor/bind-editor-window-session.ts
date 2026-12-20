import {
  createEditorWindowSession,
  type EditorWindowPorts,
} from "./create-editor-window-session";

/** Rotate the handle on renderer connection, loss and restoration, even inside the same host. */
export function bindEditorWindowSession(
  target: Pick<Window, "editor">,
  ports: EditorWindowPorts,
) {
  let revoke: (() => void) | undefined;
  const stop = ports.frameCapture.observeRendererSession((connected) => {
    revoke?.();
    revoke =
      connected || ports.getError()
        ? createEditorWindowSession(target, ports)
        : undefined;
  });
  return () => {
    stop();
    revoke?.();
  };
}
