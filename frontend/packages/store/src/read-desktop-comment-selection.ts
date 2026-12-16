import type { EditorState } from "./editor-store";

export function readDesktopCommentSelection(state: EditorState) {
  const target = state.sceneInteraction.selectedTarget;
  return (
    state.desktopCommentDraft ?? (target?.kind === "comment" ? target : null)
  );
}
