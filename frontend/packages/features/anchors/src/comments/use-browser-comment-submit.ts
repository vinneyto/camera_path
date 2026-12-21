import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import type {
  DesktopCommentSelection,
  MobilePointSelection,
} from "@camera-path/types/editor-state";
import { useEffectEvent, useLayoutEffect } from "react";

export function useBrowserCommentSubmit(
  selection: DesktopCommentSelection | MobilePointSelection,
  enabled: boolean,
  send: () => Promise<string>,
) {
  const { commentComposer } = useViewportServices();
  const sendCurrent = useEffectEvent(send);
  useLayoutEffect(() => {
    if (!enabled || selection.kind !== "surface" || !selection.browserDraft)
      return;
    return commentComposer.connect(selection, async () => {
      const result = await sendCurrent();
      if (result !== "saved")
        throw new Error(
          `Comment not confirmed (${result}). Check the composer before retrying.`,
        );
    });
  }, [commentComposer, enabled, selection]);
}
