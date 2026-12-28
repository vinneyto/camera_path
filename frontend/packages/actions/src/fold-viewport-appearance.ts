import type {
  CommentSceneDiff,
  ViewportAppearance,
} from "@camera-path/types/api";
import { DEFAULT_VIEWPORT_VIGNETTE } from "@camera-path/types/viewport-appearance-defaults";

export function foldViewportAppearance(
  base: ViewportAppearance | undefined,
  operations: readonly CommentSceneDiff["operations"][number][],
) {
  let appearance = base;
  for (const op of operations) {
    if (op.op === "set_viewport_background")
      appearance = {
        ...appearance,
        background: {
          light: null,
          dark: null,
          ...appearance?.background,
          ...op.changes,
        },
      };
    if (op.op === "set_viewport_vignette")
      appearance = {
        ...appearance,
        vignette:
          op.changes === null
            ? DEFAULT_VIEWPORT_VIGNETTE
            : {
                ...DEFAULT_VIEWPORT_VIGNETTE,
                ...appearance?.vignette,
                ...op.changes,
              },
      };
  }
  return appearance;
}
