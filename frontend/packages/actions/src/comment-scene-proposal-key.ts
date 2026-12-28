export function commentSceneProposalKey(
  projectId: string,
  pinId: string,
  proposalId?: string,
) {
  // Keep the compatibility singleton namespace distinct from actual IDs.
  return JSON.stringify([
    projectId,
    proposalId ?? null,
    proposalId === undefined ? pinId : null,
  ]);
}
