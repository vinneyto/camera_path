export function isCommentProposalVersionRead(method: string, url: string) {
  return (
    method === "GET" &&
    /^\/api\/v1\/projects\/[^/]+\/comment-pins\/[^/]+\/thread\/scene-proposals(?:\/[^/]+)?$/.test(
      url.split("?", 1)[0],
    )
  );
}
