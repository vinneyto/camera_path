"use client";

import { ApiError } from "@camera-path/api/client/orval-fetch";
import { useCommentThread } from "@camera-path/api/resources/use-comment-thread";
import type {
  CommentPin,
  CommentThreadMessageCreateMode,
} from "@camera-path/types/api";
import type { DesktopCommentSelection } from "@camera-path/types/editor-state";
import { Button } from "@camera-path/ui-kit";
import { MessageComposer } from "@camera-path/ui-kit/message-composer";
import { useState, type FormEvent } from "react";
import { DesktopCommentHistory } from "./desktop-comment-history";
import { DesktopCommentRecovery } from "./desktop-comment-recovery";
import type { DesktopCommentSubmission } from "./use-desktop-comment-submission";

interface DesktopCommentThreadProps {
  selection: DesktopCommentSelection;
  pin: CommentPin | undefined;
  canEdit: boolean;
  submission: DesktopCommentSubmission;
}

export function DesktopCommentThread({
  selection,
  pin,
  canEdit,
  submission,
}: DesktopCommentThreadProps) {
  const pinId = selection.kind === "comment" ? selection.id : undefined;
  const history = useCommentThread(pinId, canEdit);
  const { attempt, deletedPin } = submission;
  const [message, setMessage] = useState("");
  const [mode, setMode] =
    useState<CommentThreadMessageCreateMode>("add_message");
  const [sendError, setSendError] = useState<"conflict" | "rejected">();
  const missing =
    history.error instanceof ApiError && history.error.status === 404;
  const thread =
    !missing && history.data?.status === 200 ? history.data.data : undefined;
  const disabled =
    Boolean(attempt?.pending) || (pinId !== undefined && !thread);
  const blocksSend = submission.blocks(selection, message.trim(), mode);

  function changeMessage(value: string) {
    if (disabled) return;
    if (value.trim() !== message.trim()) setSendError(undefined);
    setMessage(value);
  }

  function changeMode(value: string) {
    if (disabled || value === mode) return;
    setSendError(undefined);
    setMode(value === "start_fixing_now" ? "start_fixing_now" : "add_message");
  }

  async function send() {
    setSendError(undefined);
    const result = await submission.submit(selection, message.trim(), mode);
    if (result === "saved" || result === "deleted") {
      setMessage("");
      setMode("add_message");
    } else if (result === "conflict" || result === "rejected") {
      setSendError(result);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (canEdit && !disabled && !blocksSend) void send();
  }

  if (!canEdit) {
    return pin ? (
      <p className="min-h-0 overflow-y-auto p-3 whitespace-pre-wrap wrap-anywhere text-sm">
        {pin.text}
      </p>
    ) : null;
  }

  return (
    <>
      {thread ? (
        <DesktopCommentHistory thread={thread} />
      ) : (
        <div className="min-h-0 flex-1" />
      )}
      {pinId !== undefined && history.isPending && (
        <p role="status" className="p-3 text-xs text-muted-foreground">
          Loading comment thread…
        </p>
      )}
      {history.isError && (
        <div className="flex shrink-0 items-center gap-2 px-3 py-1 text-xs">
          <p role="status">
            {missing
              ? "This comment no longer exists."
              : "Could not load the comment thread."}
          </p>
          {!missing && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void history.refetch()}
            >
              Retry
            </Button>
          )}
        </div>
      )}
      <MessageComposer
        message={message}
        onChange={changeMessage}
        onSubmit={submit}
        disabled={disabled}
        sendDisabled={blocksSend}
        label="Comment message"
        placeholder={pinId ? "Reply to this pin…" : "Leave a note on this pin…"}
        sendLabel="Send comment"
        maxLength={2000}
        content={
          attempt || deletedPin ? (
            <DesktopCommentRecovery
              attempt={attempt}
              deletedPin={deletedPin}
              onDismiss={submission.dismissDeletedPin}
              onRetry={() => void (blocksSend ? submission.retry() : send())}
            />
          ) : (
            sendError && (
              <p role="alert" className="text-xs text-destructive">
                {sendError === "conflict"
                  ? "The project changed. Review the latest data, then send again."
                  : "The comment was not saved. Your draft is still here."}
              </p>
            )
          )
        }
        sendOptions={
          <select
            aria-label="Send mode"
            className="max-w-full rounded-md bg-background px-1.5 py-1 text-xs text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
            disabled={disabled}
            value={mode}
            onChange={(event) => changeMode(event.target.value)}
          >
            <option value="add_message">Add message</option>
            <option value="start_fixing_now">Start fixing now</option>
          </select>
        }
      />
    </>
  );
}
