import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import type {
  DesktopCommentSelection,
  MobilePointSelection,
} from "@camera-path/types/editor-state";
import { useEffectEvent, useLayoutEffect } from "react";

export function useBrowserCommentSubmit(
  selection: DesktopCommentSelection | MobilePointSelection,
  enabled: boolean,
  send: (assertDispatch: () => void) => Promise<string>,
) {
  const { commentComposer } = useViewportServices();
  const sendCurrent = useEffectEvent(send);
  useLayoutEffect(() => {
    if (!enabled || selection.kind !== "surface" || !selection.browserDraft)
      return;
    return commentComposer.connect(selection, async (assertDispatch) => {
      const result = await sendCurrent(assertDispatch);
      if (result !== "saved")
        throw new Error(
          `Comment not confirmed (${result}). Check the composer before retrying.`,
        );
    });
  }, [commentComposer, enabled, selection]);
}
