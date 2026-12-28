import type { CommentSceneProposal } from "@camera-path/types/api";
import { commentSceneProposalKey } from "./comment-scene-proposal-key";

/** Old discovery responses predate both fields; don't widen the generated DTO. */
export type DiscoveredSceneProposal = Omit<
  CommentSceneProposal,
  "proposal_id" | "pin_ids"
> &
  Partial<Pick<CommentSceneProposal, "proposal_id" | "pin_ids">>;

type Entry = {
  key: string;
  proposal: DiscoveredSceneProposal;
  pinIds: readonly string[];
};

export function indexCommentSceneProposals(
  projectId: string,
  proposals: readonly DiscoveredSceneProposal[],
) {
  const owners = new Map<string, Entry>();
  const inconsistent = new Set<string>();
  for (const proposal of proposals) {
    const { pin_id, proposal_id, pin_ids } = proposal;
    const legacy = proposal_id === undefined;
    // Only the old wire shape has an implicit singleton. For new discovery,
    // membership is authoritative, independent of the compatibility route.
    if (
      legacy
        ? pin_ids !== undefined
        : typeof proposal_id !== "string" ||
          !proposal_id ||
          !Array.isArray(pin_ids)
    )
      continue;
    const pinIds = legacy ? [pin_id] : pin_ids!;
    if (
      pinIds[0] !== pin_id ||
      new Set(pinIds).size !== pinIds.length ||
      pinIds.some((id) => typeof id !== "string" || !id)
    )
      continue;
    const key = commentSceneProposalKey(projectId, pin_id, proposal_id);
    const previous = owners.get(key);
    if (!previous) owners.set(key, { key, proposal, pinIds });
    else if (JSON.stringify(previous.proposal) !== JSON.stringify(proposal))
      inconsistent.add(key);
  }
  const membership = new Map<string, string>();
  for (const { key, pinIds } of owners.values()) {
    for (const pinId of pinIds) {
      const previous = membership.get(pinId);
      if (previous !== undefined) {
        inconsistent.add(previous);
        inconsistent.add(key);
      } else membership.set(pinId, key);
    }
  }
  // Do not guess which version or membership to grant if discovery disagrees
  // with itself. Identical repetitions still represent one draft.
  for (const key of inconsistent) owners.delete(key);
  const byPin = new Map<string, Entry>();
  const entries = [...owners.values()].sort((a, b) => {
    const x = a.proposal.proposal_id ?? a.proposal.pin_id;
    const y = b.proposal.proposal_id ?? b.proposal.pin_id;
    return x < y ? -1 : x > y ? 1 : a.key < b.key ? -1 : 1;
  });
  for (const entry of entries)
    for (const pinId of entry.pinIds) byPin.set(pinId, entry);
  return { entries, byPin };
}
