import type { ProposedSceneAnchor } from "@camera-path/store/editor-store";
import type { CommentSceneDiff } from "@camera-path/types/api";

export function collectProposedAnchors(
  ownerKey: string,
  { revision, operations }: Pick<CommentSceneDiff, "revision" | "operations">,
): ProposedSceneAnchor[] {
  return operations.flatMap((op, index) =>
    op.op === "create_anchor"
      ? [{ key: JSON.stringify([ownerKey, revision, index]), data: op.data }]
      : [],
  );
}
