import type {
  CommentSceneProposal,
  LibraryAsset,
  SceneObject,
} from "@camera-path/types/api";
import { foldCommentSceneDiff } from "./fold-comment-scene-diff";
import type { CommentSceneProposalStatus } from "@camera-path/store/editor-store";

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
    operations: CommentSceneProposal["operations"],
  ) {
    try {
      return foldCommentSceneDiff(
        projectId,
        scene,
        operations,
        assets,
        pinLinks,
      );
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  for (const proposal of pending) {
    const { pin_id, revision } = proposal;
    const standalone = tryFold(canonical, proposal.operations);
    if (typeof standalone === "string") {
      status.set(pin_id, {
        state: "canonical-conflict",
        revision,
        reason: standalone,
      });
      continue;
    }
    const combined =
      after === canonical ? standalone : tryFold(after, proposal.operations);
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
    // Replay only operations already admitted to After. In this counterfactual
    // a dependent operation may no longer fit, but the rest of its draft still
    // contributes. Track object lifetimes so a skipped delete/create cannot
    // redirect a later edit or parent link to a different object with that ID.
    before = canonical;
    const afterIds = new Map(canonical.map(({ id }) => [id, 0]));
    const beforeIds = new Map(afterIds);
    let incarnation = 0;
    for (const proposal of accepted) {
      for (const operation of proposal.operations) {
        const id = operation.object_id;
        const target = afterIds.get(id);
        const parent =
          operation.op === "create_model"
            ? operation.data.parent_id
            : operation.op === "update_model"
              ? operation.changes.parent_id
              : null;
        // Setting the panorama names the same singleton slot whether or not a
        // previous proposal created it. The fold still checks its exact ID.
        const setsSkybox = operation.op === "set_skybox" && !!operation.asset;
        const creates =
          operation.op === "create_model" ||
          operation.op === "create_light" ||
          (setsSkybox && target === undefined);
        const removes =
          operation.op === "delete_model" ||
          operation.op === "delete_light" ||
          (operation.op === "set_skybox" && !operation.asset);
        if (creates) afterIds.set(id, ++incarnation);
        if (removes) afterIds.delete(id);
        if (
          proposal.pin_id === beforePinId ||
          (!setsSkybox && beforeIds.get(id) !== target) ||
          (parent && beforeIds.get(parent) !== afterIds.get(parent))
        )
          continue;
        const remaining = tryFold(before, [operation]);
        if (typeof remaining === "string") continue;
        before = remaining;
        if (creates) beforeIds.set(id, incarnation);
        else if (setsSkybox && target !== undefined) beforeIds.set(id, target);
        if (removes) beforeIds.delete(id);
      }
    }
  }
  return { before, after, status };
}
