import { getCommentSceneDiff } from "@camera-path/api/client/generated/client";
import { ApiError } from "@camera-path/api/client/orval-fetch";
import { readSceneReviewCanonical } from "@camera-path/api/resources/read-scene-review-canonical";
import type { QueryClient } from "@tanstack/react-query";
import type {
  ReviewedScenePair,
  SceneApplyAccess,
} from "./create-comment-scene-apply";

export async function readReviewedProposalResult(
  client: QueryClient,
  pair: ReviewedScenePair,
  { signal, isCurrent: permission }: SceneApplyAccess,
) {
  const pinIds = pair.proposalId === undefined ? [] : (pair.pinIds ?? []);
  // Keep the initiating route first. Only try captured members of this exact
  // shared version, and let an authorized HTTP read prove they still link to it.
  for (const pinId of new Set([pair.pinId, ...pinIds])) {
    if (!permission()) return;
    try {
      const canonical = await readSceneReviewCanonical(
        client,
        pair.projectId,
        pinId,
        {
          permission,
          signal,
          includeTrajectory: !!pair.camera?.trajectory,
          includeLidar: !!pair.camera?.trajectory?.after.lidar_timeline,
          includeAnchors: pair.createsAnchors,
        },
      );
      if (!permission()) return;
      // Sample the exact result *after* reading the canonical scene: an
      // in-flight Apply could have committed between an earlier GET and this one.
      const exact = await getCommentSceneDiff(pair.projectId, pinId, {
        signal,
      });
      if (!permission()) return;
      if (exact.status === 200 && exact.data.proposal_id === pair.proposalId)
        return {
          canonical,
          exact: exact.data,
          pinId,
          pinIds: new Set([pair.pinId, ...pinIds]),
        };
      // A present, different identity is not evidence about the reviewed proposal.
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 404) throw error;
    }
  }
}
