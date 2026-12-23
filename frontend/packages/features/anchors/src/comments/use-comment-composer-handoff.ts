import { useState } from "react";
import { flushSync } from "react-dom";
import type {
  DesktopCommentSelection,
  MobilePointSelection,
} from "@camera-path/types/editor-state";

export function useCommentComposerHandoff<
  T extends DesktopCommentSelection | MobilePointSelection,
>(selection: T | null) {
  const [mount, setMount] = useState({
    selection,
    key: 0,
    carriedGeneration: undefined as number | undefined,
  });
  if (mount.selection !== selection)
    setMount({
      selection,
      key: mount.key + 1,
      carriedGeneration: undefined,
    });

  return {
    key: mount.key,
    carriedGeneration: mount.carriedGeneration,
    toSavedPin(complete: () => T | undefined, carriedGeneration: number) {
      // Change the external selection and the React key owner together. The
      // exact successor object cannot match a later opening of the same pin.
      flushSync(() => {
        const next = complete();
        if (next)
          setMount((previous) => ({
            ...previous,
            selection: next,
            carriedGeneration,
          }));
      });
    },
  };
}
