import type { ViewportAppearance } from "./api";
import { DEFAULT_VIEWPORT_VIGNETTE } from "./viewport-appearance-defaults";

export function sameViewportAppearance(
  a: ViewportAppearance | undefined,
  b: ViewportAppearance | undefined,
) {
  if (a === b) return true;
  return (
    (a?.background?.light ?? null) === (b?.background?.light ?? null) &&
    (a?.background?.dark ?? null) === (b?.background?.dark ?? null) &&
    (
      Object.keys(
        DEFAULT_VIEWPORT_VIGNETTE,
      ) as (keyof typeof DEFAULT_VIEWPORT_VIGNETTE)[]
    ).every(
      (field) =>
        (a?.vignette?.[field] ?? DEFAULT_VIEWPORT_VIGNETTE[field]) ===
        (b?.vignette?.[field] ?? DEFAULT_VIEWPORT_VIGNETTE[field]),
    )
  );
}
