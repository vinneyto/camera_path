"use client";
import { useEditorActions } from "@camera-path/actions";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import {
  useDesktopCommentSelection,
  useEditorTool,
  useMobilePointSelection,
  useSceneInteraction,
} from "@camera-path/store";
import { useEffect, useEffectEvent } from "react";

/** Last-resort desktop Escape, including when focus is in the objects list. */
export function useClearSceneSelectionOnEscape() {
  const { selectSceneTarget, exitSceneGroup } = useEditorActions();
  const { selectedObjectId, groupPath } = useSceneInteraction();
  const { activeTool } = useEditorTool();
  const desktopComment = useDesktopCommentSelection();
  const mobilePoint = useMobilePointSelection();
  const mobile = useMobileScene();
  const clear = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.repeat ||
      event.isComposing ||
      mobile ||
      activeTool !== null ||
      desktopComment !== null ||
      mobilePoint !== null ||
      (selectedObjectId === null && groupPath.length === 0)
    )
      return;
    // The desktop panel handles its own Escape (annotation, draft or saved
    // target) and focus restoration. Its saved-target close uses this same
    // canonical action; never clear an object underneath a draft.
    event.preventDefault();
    if (groupPath.length) return exitSceneGroup();
    if (selectedObjectId === null) return;
    selectSceneTarget({
      target: null,
      ifCurrentTarget: { kind: "object", id: selectedObjectId },
    });
  });
  useEffect(() => {
    function keyDown(event: KeyboardEvent) {
      if (event.key === "Escape") clear(event);
    }
    // Bubble on window, after dialog, menu and gesture handlers have had the
    // opportunity to consume the event, even when focus is outside the scene.
    window.addEventListener("keydown", keyDown);
    return () => window.removeEventListener("keydown", keyDown);
  }, []);
}
