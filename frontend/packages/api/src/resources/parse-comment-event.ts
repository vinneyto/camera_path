// The #356 event is an invalidation hint, never a message or pin DTO.
type CommentEvent = {
  action: "created" | "updated" | "deleted";
  project_id: string;
  comment_id: string;
} & ({ entity: "comment" } | { entity: "message"; message_id: string });

export function parseCommentEvent(data: unknown): CommentEvent | null {
  if (typeof data !== "string") return null;
  let event: Record<string, unknown> | null;
  try {
    event = JSON.parse(data);
  } catch {
    return null;
  }
  if (
    !event ||
    (event.action !== "created" &&
      event.action !== "updated" &&
      event.action !== "deleted") ||
    typeof event.project_id !== "string" ||
    !event.project_id ||
    typeof event.comment_id !== "string" ||
    !event.comment_id
  )
    return null;
  const ids = {
    action: event.action,
    project_id: event.project_id,
    comment_id: event.comment_id,
  } as const;
  if (
    event.entity === "message" &&
    typeof event.message_id === "string" &&
    event.message_id &&
    Object.keys(event).length === 5
  )
    return { ...ids, entity: "message", message_id: event.message_id };
  if (event.entity === "comment" && Object.keys(event).length === 4)
    return { ...ids, entity: "comment" };
  return null;
}
