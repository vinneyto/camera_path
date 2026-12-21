import type {
  CommentSceneProposal,
  LibraryAsset,
  SceneObject,
} from "@camera-path/types/api";
import { foldCommentSceneDiff } from "./fold-comment-scene-diff";

export type CommentSceneProposalStatus = { revision: number } & (
  | { state: "included" }
  | { state: "canonical-conflict" | "preview-conflict"; reason: string }
);

export type CommentSceneComposition = {
  after: readonly SceneObject[];
  before: readonly SceneObject[];
  status: ReadonlyMap<string, CommentSceneProposalStatus>;
};

/**
 * Compose a fresh discovery snapshot from the saved scene. Each draft must be
 * valid on its own (Apply does not include other drafts) and on the accumulated
 * preview. These checks are a preflight, not authorization or a render receipt.
 */
export function composeCommentSceneDiffs(
  projectId: string,
  canonical: readonly SceneObject[],
  proposals: readonly CommentSceneProposal[],
  assets: ReadonlyMap<string, LibraryAsset>,
  {
    beforePinId,
    pinLinks,
  }: { beforePinId?: string; pinLinks?: ReadonlySet<string> } = {},
): CommentSceneComposition {
  const pending = proposals
    .filter(({ state, receipt }) => state === "draft" && receipt === null)
    .sort((a, b) => (a.pin_id < b.pin_id ? -1 : a.pin_id > b.pin_id ? 1 : 0));
  const accepted: CommentSceneProposal[] = [];
  const status = new Map<string, CommentSceneProposalStatus>();
  let after = canonical;

  function tryFold(
    scene: readonly SceneObject[],
    proposal: CommentSceneProposal,
  ) {
    try {
      return foldCommentSceneDiff(
        projectId,
        scene,
        proposal.operations,
        assets,
        pinLinks,
      );
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  for (const proposal of pending) {
    const { pin_id, revision } = proposal;
    const standalone = tryFold(canonical, proposal);
    if (typeof standalone === "string") {
      status.set(pin_id, {
        state: "canonical-conflict",
        revision,
        reason: standalone,
      });
      continue;
    }
    const combined =
      after === canonical ? standalone : tryFold(after, proposal);
    if (typeof combined === "string") {
      status.set(pin_id, {
        state: "preview-conflict",
        revision,
        reason: combined,
      });
      continue;
    }
    after = combined;
    accepted.push(proposal);
    status.set(pin_id, { state: "included", revision });
  }

  let before = after;
  if (
    beforePinId !== undefined &&
    status.get(beforePinId)?.state === "included"
  ) {
    // Compare the same accepted set, not a new contest in which a rejected
    // proposal can replace the selected one. A remaining dependency that no
    // longer folds is omitted atomically without changing After's statuses.
    before = canonical;
    for (const proposal of accepted) {
      if (proposal.pin_id === beforePinId) continue;
      const remaining = tryFold(before, proposal);
      if (typeof remaining !== "string") before = remaining;
    }
  }
  return { before, after, status };
}
