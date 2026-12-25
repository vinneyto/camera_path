"use client";

import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useProjectId } from "@camera-path/store";
import type { DesktopCommentSelection } from "@camera-path/types/editor-state";
import type { CommentThread } from "@camera-path/types/api";
import type { ReactNode } from "react";
import { CommentHistory } from "./comment-history";
import { CommentProposalHistory } from "./comment-proposal-history";

export function CommentThreadTimeline({
  thread,
  selection,
  layout,
  disabled,
  editFirstNote,
}: {
  thread: CommentThread;
  selection: Extract<DesktopCommentSelection, { kind: "comment" }>;
  layout: "desktop" | "mobile";
  disabled: boolean;
  editFirstNote?: (text: string) => ReactNode;
}) {
  const { canEdit, sessionId } = useAuth();
  const projectId = useProjectId();
  const published = thread.messages.some(
    ({ tool_activity: activity }) =>
      activity?.tool === "create_proposal" &&
      activity.state === "succeeded" &&
      !!activity.proposal_version_id,
  );
  if (!published || !canEdit || !sessionId)
    return (
      <CommentHistory
        thread={thread}
        editFirstNote={editFirstNote}
        compact={layout === "mobile"}
      />
    );
  return (
    <CommentProposalHistory
      key={JSON.stringify([projectId, selection.id, layout, sessionId])}
      thread={thread}
      selection={selection}
      layout={layout}
      disabled={disabled}
      sessionId={sessionId}
      editFirstNote={editFirstNote}
    />
  );
}
