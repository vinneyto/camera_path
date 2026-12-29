import type { PendingCommentSceneDiffs } from "@camera-path/types/api";
import {
  indexCommentSceneProposals,
  type DiscoveredSceneProposal,
} from "./index-comment-scene-proposals";

/** Compare discovery for the held display's trusted project, not a payload identity. */
export function sameCommentAfterDiscovery(
  projectId: string,
  previous: PendingCommentSceneDiffs,
  next: PendingCommentSceneDiffs,
  proposalId: string | undefined,
  confirmedPin: string | undefined,
) {
  if (
    !projectId ||
    "preview_assets" in next ||
    (next.scene_revision !== previous.scene_revision &&
      next.scene_revision !== previous.scene_revision + 1) ||
    next.proposals.length !== previous.proposals.length ||
    JSON.stringify([...next.protected_object_ids].sort()) !==
      JSON.stringify([...previous.protected_object_ids].sort())
  )
    return false;
  const before = indexCommentSceneProposals(
    projectId,
    previous.proposals,
  ).entries;
  const after = indexCommentSceneProposals(projectId, next.proposals).entries;
  // The composition index collapses identical duplicates. They are still
  // ambiguous evidence for holding the old display, just like collisions.
  if (
    before.length !== previous.proposals.length ||
    after.length !== next.proposals.length
  )
    return false;

  function content(draft: DiscoveredSceneProposal, sceneRevision: number) {
    const { projection, camera_projection: camera } = draft;
    if (projection && projection.scene_revision !== sceneRevision) return;
    const route = camera?.trajectory;
    if (
      camera != null &&
      (camera.scene_revision !== sceneRevision ||
        camera.pipeline === undefined ||
        (route !== null &&
          (route?.before?.revision !== sceneRevision ||
            route?.after?.revision !== sceneRevision ||
            route.before.project_id !== projectId ||
            route.after.project_id !== projectId)))
    )
      return;
    return JSON.stringify(
      {
        ...draft,
        pin_id: undefined,
        pin_ids: undefined,
        // The discovery serializers restamp the structural projection and
        // camera envelope, including both compiled trajectory revisions.
        // Keep the actual timeline, route, pipeline, and null/absent states.
        projection: projection
          ? { ...projection, scene_revision: 0 }
          : projection,
        camera_projection: camera
          ? {
              ...camera,
              scene_revision: 0,
              trajectory: route
                ? {
                    ...route,
                    before: { ...route.before, revision: 0 },
                    after: { ...route.after, revision: 0 },
                  }
                : route,
            }
          : camera,
      },
      (_key, value: unknown) =>
        value && typeof value === "object" && !Array.isArray(value)
          ? Object.fromEntries(
              Object.entries(value).sort(([a], [b]) =>
                a < b ? -1 : a > b ? 1 : 0,
              ),
            )
          : value,
    );
  }
  const advanced = next.scene_revision !== previous.scene_revision;
  return before.every(({ key, proposal: old, pinIds: oldPeers }, i) => {
    const { key: nextKey, proposal: draft, pinIds: nextPeers } = after[i];
    if (key !== nextKey) return false;
    const oldContent = content(old, previous.scene_revision);
    if (!oldContent || oldContent !== content(draft, next.scene_revision))
      return false;
    if (!oldPeers.every((id) => nextPeers.includes(id))) return false;
    const addsPeer =
      !!proposalId && draft.proposal_id === proposalId && advanced;
    if (nextPeers.length !== oldPeers.length + Number(addsPeer)) return false;
    return (
      !addsPeer ||
      !confirmedPin ||
      nextPeers.find((id) => !oldPeers.includes(id)) === confirmedPin
    );
  });
}
