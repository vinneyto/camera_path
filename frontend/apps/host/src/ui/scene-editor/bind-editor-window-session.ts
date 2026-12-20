import {
  createEditorWindowSession,
  type EditorWindowPorts,
} from "./create-editor-window-session";

/** Publish a new handle for each renderer connection, even inside the same host. */
export function bindEditorWindowSession(
  target: Pick<Window, "editor">,
  ports: EditorWindowPorts,
) {
  let revoke: (() => void) | undefined;
  const stop = ports.frameCapture.observeConnection((connected) => {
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
