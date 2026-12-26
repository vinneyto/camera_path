import type { CommentProposalVersion } from "@camera-path/types/api";

export function selectCommentProposalVersion(
  versions: readonly CommentProposalVersion[],
  explicitId: string | undefined,
) {
  // The authorized list is in ascending publication order. An absent explicit
  // choice deliberately has no fallback (including when history is refreshed).
  return explicitId === undefined
    ? versions.at(-1)
    : versions.find(({ version_id }) => version_id === explicitId);
}
