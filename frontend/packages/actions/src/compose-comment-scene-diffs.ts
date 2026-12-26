import type { CommentSceneProposal, SceneObject } from "@camera-path/types/api";
import { foldCommentSceneDiff } from "./fold-comment-scene-diff";
import type { ScenePreviewAsset } from "./scene-preview-types";
import type { CommentSceneProposalStatus } from "@camera-path/store/editor-store";

export type CommentSceneComposition = {
  after: readonly SceneObject[];
  before: readonly SceneObject[];
  afterRecreatedIds: ReadonlySet<string>;
  beforeRecreatedIds: ReadonlySet<string>;
  afterPlacements: ReadonlyMap<string, string>;
  beforePlacements: ReadonlyMap<string, string>;
  status: ReadonlyMap<string, CommentSceneProposalStatus>;
};

type Operation = CommentSceneProposal["operations"][number];
type Identities = Map<string, symbol>;
type Target = { object?: symbol; parent?: symbol };
const localTransforms = ["position", "quaternion", "scale"] as const;

/**
 * Compose a fresh discovery snapshot from the saved scene. Each draft must be
 * valid on its own (Apply does not include other drafts) and on the accumulated
 * preview. These checks are a preflight, not authorization or a render receipt.
 */
export function composeCommentSceneDiffs(
  projectId: string,
  canonical: readonly SceneObject[],
  proposals: readonly CommentSceneProposal[],
  assets: ReadonlyMap<string, ScenePreviewAsset>,
  {
    beforePinId,
    pinLinks,
    exact,
  }: {
    beforePinId?: string;
    pinLinks?: ReadonlySet<string>;
    exact?: CommentSceneProposal & { versionId: string };
  } = {},
): CommentSceneComposition {
  const pending = proposals
    .filter(
      ({ pin_id, state, receipt }) =>
        pin_id !== exact?.pin_id && state === "draft" && receipt === null,
    )
    .sort((a, b) => (a.pin_id < b.pin_id ? -1 : a.pin_id > b.pin_id ? 1 : 0));
  if (exact) {
    // History substitutes the selected thread, giving its exact operations
    // priority over the ordinary pin-ID order. Before omits that substitution.
    pending.unshift(exact);
    beforePinId = exact.pin_id;
  }
  const status = new Map<string, CommentSceneProposalStatus>();
  const originalIds = new Map(canonical.map(({ id }) => [id, Symbol()]));
  const origins = new Map<symbol, string>();
  const accepted: {
    proposal: CommentSceneProposal;
    trace: Target[];
    births: symbol[];
  }[] = [];
  let after = canonical;
  let afterIds = originalIds;

  function tryFold(
    scene: readonly SceneObject[],
    operations: readonly Operation[],
    visit?: Parameters<typeof foldCommentSceneDiff>[5],
  ) {
    try {
      return foldCommentSceneDiff(
        projectId,
        scene,
        operations,
        assets,
        pinLinks,
        visit,
      );
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  function target(
    ids: Identities,
    op: Operation,
    object?: SceneObject,
  ): Target {
    let parent: string | null | undefined;
    if (op.op === "create_model") parent = op.data.parent_id;
    if (op.op === "update_model") {
      const { parent_id, position, quaternion, scale } = op.changes;
      // Local transform fields address the existing parent frame unless the
      // operation explicitly sets a new parent (including detaching to root).
      parent =
        parent_id !== undefined
          ? parent_id
          : position || quaternion || scale
            ? object?.parent_id
            : undefined;
    }
    return {
      // Panorama operations address a singleton slot. The fold still checks
      // placement ID and validates every operation's type/field constraints.
      object: op.op === "set_skybox" ? undefined : ids.get(op.object_id),
      parent: parent ? ids.get(parent) : undefined,
    };
  }

  function advance(ids: Identities, op: Operation, birth: symbol) {
    if (op.op === "create_model" || op.op === "create_light")
      ids.set(op.object_id, birth);
    if (op.op === "delete_model" || op.op === "delete_light")
      ids.delete(op.object_id);
    if (op.op === "set_skybox") {
      if (!op.asset) ids.delete(op.object_id);
      else if (!ids.has(op.object_id)) ids.set(op.object_id, birth);
    }
  }

  function assertSameTarget(expected: Target, observed: Target) {
    if (expected.object !== observed.object)
      throw new Error(
        "The placement ID no longer names the same object in the combined preview.",
      );
    if (expected.parent !== observed.parent)
      throw new Error(
        "The combined preview references a different parent placement.",
      );
  }

  const ancestors = new Set<string>();
  const inheritedEffects = new Map<string, "visibility" | "transform">();
  if (exact) {
    const parents = new Map(
      canonical.map(({ id, parent_id }) => [id, parent_id]),
    );
    for (const op of exact.operations) {
      if (
        op.op === "create_model" ||
        op.op === "delete_model" ||
        (op.op === "update_model" &&
          (op.changes.parent_id !== undefined ||
            localTransforms.some((field) => op.changes[field] !== undefined)))
      ) {
        inheritedEffects.set(op.object_id, "transform");
      } else if (
        op.op === "update_model" &&
        op.changes.visible !== undefined &&
        !inheritedEffects.has(op.object_id)
      ) {
        inheritedEffects.set(op.object_id, "visibility");
      }
      const parent =
        op.op === "create_model"
          ? op.data.parent_id
          : op.op === "update_model"
            ? op.changes.parent_id
            : undefined;
      for (const root of [parents.get(op.object_id), parent]) {
        for (let id = root; id && !ancestors.has(id); id = parents.get(id))
          ancestors.add(id);
      }
    }
  }

  function masksExact(op: Operation) {
    if (
      ancestors.has(op.object_id) &&
      (op.op === "delete_model" ||
        (op.op === "update_model" &&
          Object.keys(op.changes).some((field) =>
            [
              "parent_id",
              "position",
              "quaternion",
              "scale",
              "visible",
            ].includes(field),
          )))
    )
      return true;
    return exact?.operations.some((selected) => {
      if (op.op === "set_skybox" && selected.op === "set_skybox") return true;
      if (op.object_id !== selected.object_id) return false;
      if (op.op !== "update_model" || selected.op !== "update_model")
        return true;
      // Even the same value would hide the comparison by also changing
      // Before. Disjoint fields (e.g. a name and a translation) may coexist.
      return (
        Object.keys(op.changes).some((field) =>
          Object.hasOwn(selected.changes, field),
        ) ||
        op.changes.visible === false ||
        op.changes.parent_id !== undefined
      );
    });
  }

  function changesExactDescendants(
    operations: readonly Operation[],
    combined: readonly SceneObject[],
    combinedIds: Identities,
  ) {
    if (!inheritedEffects.size) return false;
    const previous = new Map(after.map((object) => [object.id, object]));
    const next = new Map(combined.map((object) => [object.id, object]));

    function inheritsSelectedEffect(
      scene: ReadonlyMap<string, SceneObject>,
      id: string,
      transformOnly: boolean,
    ) {
      for (let parent = scene.get(id)?.parent_id; parent;) {
        const effect = inheritedEffects.get(parent);
        if (effect === "transform" || (!transformOnly && effect)) return true;
        parent = scene.get(parent)?.parent_id;
      }
      return false;
    }

    // Compare the entire neighboring draft before admitting it. Following
    // both graphs catches objects leaving or entering the affected subtree,
    // including new or removed placements. Unrelated fields remain composable.
    return operations.some(({ object_id: id }) => {
      const from = previous.get(id);
      const to = next.get(id);
      if (from === to) return false;
      const transformOnly =
        from &&
        to &&
        afterIds.get(id) === combinedIds.get(id) &&
        from.parent_id === to.parent_id &&
        from.visible === to.visible;
      if (
        transformOnly &&
        !localTransforms.some((field) =>
          from[field].some((value, i) => value !== to[field][i]),
        )
      )
        return false;
      return (
        inheritsSelectedEffect(previous, id, !!transformOnly) ||
        inheritsSelectedEffect(next, id, !!transformOnly)
      );
    });
  }

  for (const proposal of pending) {
    const { pin_id, revision, operations } = proposal;
    if (exact && proposal !== exact && operations.some(masksExact)) {
      status.set(pin_id, {
        state: "preview-conflict",
        revision,
        reason: "This draft would mask the selected version.",
      });
      continue;
    }
    const trace: Target[] = [];
    const births = operations.map(() => Symbol());
    operations.forEach((op, index) => {
      if (op.op === "create_model" || op.op === "set_skybox")
        origins.set(
          births[index]!,
          JSON.stringify([
            pin_id,
            proposal === exact ? exact.versionId : revision,
            index,
          ]),
        );
    });
    const standaloneIds = new Map(originalIds);
    const standalone = tryFold(canonical, operations, (op, index, object) => {
      trace.push(target(standaloneIds, op, object));
      advance(standaloneIds, op, births[index]!);
    });
    if (typeof standalone === "string") {
      status.set(pin_id, {
        state: "canonical-conflict",
        revision,
        reason: standalone,
      });
      continue;
    }
    const combinedIds = after === canonical ? standaloneIds : new Map(afterIds);
    const combined =
      after === canonical
        ? standalone
        : tryFold(after, operations, (op, index, object) => {
            assertSameTarget(trace[index]!, target(combinedIds, op, object));
            advance(combinedIds, op, births[index]!);
          });
    if (typeof combined === "string") {
      status.set(pin_id, {
        state: "preview-conflict",
        revision,
        reason: combined,
      });
      continue;
    }
    if (
      exact &&
      proposal !== exact &&
      status.get(exact.pin_id)?.state === "included" &&
      changesExactDescendants(operations, combined, combinedIds)
    ) {
      status.set(pin_id, {
        state: "preview-conflict",
        revision,
        reason:
          "This draft would change the selected version's effect on child models.",
      });
      continue;
    }
    after = combined;
    afterIds = combinedIds;
    accepted.push({ proposal, trace, births });
    status.set(pin_id, { state: "included", revision });
  }

  let before = after;
  let beforeIds = afterIds;
  if (
    beforePinId !== undefined &&
    status.get(beforePinId)?.state === "included"
  ) {
    // Replay only the admitted drafts. A dependent operation can now be
    // impossible; leave it out without dropping its draft's unrelated edits.
    before = canonical;
    beforeIds = new Map(originalIds);
    for (const { proposal, trace, births } of accepted) {
      if (proposal.pin_id === beforePinId) continue;
      for (const [index, op] of proposal.operations.entries()) {
        const remaining = tryFold(before, [op], (_, __, object) => {
          assertSameTarget(trace[index]!, target(beforeIds, op, object));
        });
        if (typeof remaining === "string") continue;
        before = remaining;
        advance(beforeIds, op, births[index]!);
      }
    }
  }

  function recreated(ids: Identities) {
    return new Set(
      [...originalIds]
        .filter(([id, birth]) => ids.has(id) && ids.get(id) !== birth)
        .map(([id]) => id),
    );
  }
  function placements(ids: Identities) {
    const result = new Map<string, string>();
    for (const [id, birth] of ids) {
      const origin = origins.get(birth);
      if (origin) result.set(id, origin);
    }
    return result;
  }
  return {
    before,
    after,
    beforeRecreatedIds: recreated(beforeIds),
    afterRecreatedIds: recreated(afterIds),
    beforePlacements: placements(beforeIds),
    afterPlacements: placements(afterIds),
    status,
  };
}
