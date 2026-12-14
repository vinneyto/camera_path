"use client";

import { useSubmitCommentThreadMessage } from "@camera-path/actions/mutations/comment-pins/use-submit-comment-thread-message";
import { ApiError } from "@camera-path/api/client/orval-fetch";
import { useCommentThread } from "@camera-path/api/resources/use-comment-thread";
import type {
  CommentPin,
  CommentThreadMessageCreateMode,
} from "@camera-path/types/api";
import type { DesktopCommentSelection } from "@camera-path/types/editor-state";
import { Button } from "@camera-path/ui-kit";
import { MessageComposer } from "@camera-path/ui-kit/message-composer";
import { useRef, useState, type FormEvent } from "react";
import { DesktopCommentHistory } from "./desktop-comment-history";

interface DesktopCommentThreadProps {
  selection: DesktopCommentSelection;
  pin: CommentPin | undefined;
  canEdit: boolean;
  onPinCreated: (id: string) => void;
}

export function DesktopCommentThread({
  selection,
  pin,
  canEdit,
  onPinCreated,
}: DesktopCommentThreadProps) {
  const pinId = selection.kind === "comment" ? selection.id : undefined;
  const history = useCommentThread(pinId, canEdit);
  const mutation = useSubmitCommentThreadMessage();
  const [message, setMessage] = useState("");
  const [mode, setMode] =
    useState<CommentThreadMessageCreateMode>("add_message");
  const messageId = useRef<string | null>(null);
  const inFlight = useRef(false);
  const missing =
    history.error instanceof ApiError && history.error.status === 404;
  const thread =
    !missing && history.data?.status === 200 ? history.data.data : undefined;
  const disabled = mutation.isPending || (pinId !== undefined && !thread);

  function changeMessage(value: string) {
    if (inFlight.current) return;
    if (value.trim() !== message.trim()) {
      messageId.current = null;
      mutation.reset();
    }
    setMessage(value);
  }

  function changeMode(value: string) {
    if (inFlight.current || value === mode) return;
    messageId.current = null;
    mutation.reset();
    setMode(value === "start_fixing_now" ? "start_fixing_now" : "add_message");
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = message.trim();
    if (!canEdit || disabled || inFlight.current || !text) return;
    const id = (messageId.current ??= crypto.randomUUID());
    const body = { text, mode, client_message_id: id };
    inFlight.current = true;
    try {
      const saved = await mutation.submit(
        selection.kind === "surface"
          ? {
              kind: "create",
              body: { ...body, position: selection.hit.position },
            }
          : { kind: "append", pinId: selection.id, body },
      );
      messageId.current = null;
      setMessage("");
      setMode("add_message");
      if (selection.kind === "surface") onPinCreated(saved.pin.id);
    } catch {
      // Keep the draft and its ID until it changes or this selection is closed.
    } finally {
      inFlight.current = false;
    }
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
        label="Comment message"
        placeholder={pinId ? "Reply to this pin…" : "Leave a note on this pin…"}
        sendLabel="Send comment"
        maxLength={2000}
        content={
          mutation.error && (
            <p role="alert" className="text-xs text-destructive">
              {mutation.error instanceof ApiError &&
              mutation.error.payload?.code === "revision_conflict"
                ? "The project changed. Review the latest data, then send again."
                : "Could not confirm the save. Your draft is still here; try sending again."}
            </p>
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
