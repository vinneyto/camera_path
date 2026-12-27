import type { ProposedSceneAnchor } from "@camera-path/store/editor-store";
import type { CommentSceneDiff } from "@camera-path/types/api";

export function collectProposedAnchors(
  pinId: string,
  { revision, operations }: Pick<CommentSceneDiff, "revision" | "operations">,
): ProposedSceneAnchor[] {
  return operations.flatMap((op, index) =>
    op.op === "create_anchor"
      ? [{ key: JSON.stringify([pinId, revision, index]), data: op.data }]
      : [],
  );
}
