import type {
  CommentProposalVersionRead,
  CommentProposalVersionReceipt,
} from "@camera-path/types/api";

export function verifyCommentProposalReceipt(
  versionId: string,
  exact: CommentProposalVersionRead,
  canonicalRevision: number,
  acknowledged: CommentProposalVersionReceipt | undefined,
) {
  const { version, scene_revision: observed } = exact;
  const receipt = version.receipt;
  return (
    version.version_id === versionId &&
    version.state === "applied" &&
    receipt?.version_id === versionId &&
    Number.isSafeInteger(receipt.applied_scene_revision) &&
    receipt.applied_scene_revision > version.base_scene_revision &&
    receipt.applied_scene_revision <= observed &&
    observed <= canonicalRevision &&
    (!acknowledged ||
      (acknowledged.version_id === versionId &&
        acknowledged.applied_scene_revision === receipt.applied_scene_revision))
  );
}
