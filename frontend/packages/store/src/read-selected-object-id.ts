import type { EditorState } from "./editor-store";

export function readSelectedObjectId(state: EditorState) {
  const target = state.sceneInteraction.selectedTarget;
  return target?.kind === "object" ? target.id : null;
}
