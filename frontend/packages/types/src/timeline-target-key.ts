import type { VisibilityTargetKind } from "./api";

export function timelineTargetKey(kind: VisibilityTargetKind, id: string) {
  return kind === "text_label" ||
    kind === "distance_measurement" ||
    kind === "area_measurement"
    ? `${kind}:${id}`
    : id;
}
