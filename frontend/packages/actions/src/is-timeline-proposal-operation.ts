import type { CommentSceneDiff } from "@camera-path/types/api";

export function isTimelineProposalOperation(
  operation: CommentSceneDiff["operations"][number],
) {
  return (
    operation.op === "add_timeline" ||
    operation.op === "remove_timeline" ||
    operation.op === "add_keyframe" ||
    operation.op === "remove_keyframe"
  );
}
