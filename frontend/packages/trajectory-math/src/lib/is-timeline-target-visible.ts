import type {
  TimelineGroupTarget,
  TimelinePlacementTarget,
  TimelinePresentationFrame,
} from "@camera-path/types/timeline-presentation";

/** AND the target's saved and timeline gates with those of all its saved ancestor groups. */
export function isTimelineTargetVisible(
  frame: TimelinePresentationFrame,
  target: TimelinePlacementTarget | TimelineGroupTarget,
  savedVisible: boolean,
  ancestors: Iterable<Readonly<{ id: string; visible: boolean }>>,
): boolean {
  const targets = target.kind === "placement" ? frame.placements : frame.groups;
  if (!savedVisible || targets.get(target.id)?.visible === false) return false;

  for (const { id, visible } of ancestors) {
    if (!visible || frame.groups.get(id)?.visible === false) return false;
  }
  return true;
}
