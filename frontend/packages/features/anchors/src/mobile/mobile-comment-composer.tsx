"use client";

import { CommentDispatchBlockedError } from "@camera-path/actions/mutations/comment-pins/comment-dispatch-blocked-error";
import { useSceneWriteGuard } from "@camera-path/actions/use-scene-write-guard";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import {
  MAX_COMMENT_TEXT_LENGTH,
  type MobilePointSelection,
} from "@camera-path/types/editor-state";
import { MessageComposer } from "@camera-path/ui-kit/message-composer";
import { Camera, X } from "lucide-react";
import { useState, type Ref } from "react";
import { CommentRecovery } from "../comments/comment-recovery";
import { useBrowserCommentSubmit } from "../comments/use-browser-comment-submit";
import type { useCommentAnnotation } from "../comments/use-comment-annotation";
import type { CommentSubmission } from "../comments/use-comment-submission";

export function MobileCommentComposer({
  selection,
  submission,
  annotation,
  inputRef,
  blocked,
  hidden,
}: {
  selection: MobilePointSelection;
  submission: CommentSubmission<MobilePointSelection>;
  annotation: ReturnType<typeof useCommentAnnotation>;
  inputRef?: Ref<HTMLTextAreaElement>;
  blocked: boolean;
  hidden: boolean;
}) {
  const { events } = useViewportServices();
  const [message, setMessage] = useState(() =>
    selection.kind === "surface" ? (selection.browserDraft?.text ?? "") : "",
  );
  const [sendError, setSendError] = useState<string>();
  const { attempt, deletedPin } = submission;
  const text = message.trim();
  const canSend =
    !blocked &&
    !attempt &&
    !annotation.capturing &&
    !annotation.draft &&
    (Boolean(annotation.frame) || !annotation.error);
  const first = selection.kind === "surface";

  const allowed = useSceneWriteGuard();
  async function send() {
    if (!allowed() || !text || !canSend) return "blocked";
    setSendError(undefined);
    annotation.setError(undefined);
    try {
      const attachment = annotation.encode();
      const result = await submission.submit(selection, text, attachment);
      if (result === "saved") {
        setMessage((current) => (current.trim() === text ? "" : current));
        annotation.cancel();
      } else if (result === "conflict" || result === "rejected") {
        setSendError(
          result === "conflict"
            ? "The project changed. Review the latest data, then send again."
            : "The comment was not saved. Your draft is still here.",
        );
      }
      return result;
    } catch (error) {
      if (error instanceof CommentDispatchBlockedError) throw error;
      annotation.setError(
        error instanceof Error
          ? error.message
          : "Could not prepare the screenshot.",
      );
      return "rejected";
    }
  }
  useBrowserCommentSubmit(selection, !hidden, send);

  async function retryOriginal() {
    const sameThread = submission.ownsAttempt(selection);
    const original = attempt?.submission.body.text;
    if ((await submission.retry()) === "saved" && sameThread) {
      setMessage((current) => (current.trim() === original ? "" : current));
      annotation.cancel();
    }
  }

  return (
    <div hidden={hidden} className="shrink-0">
      <MessageComposer
        message={message}
        label="Comment text"
        placeholder={first ? "Write a comment" : "Reply to this pin…"}
        sendLabel="Send comment"
        inputRef={inputRef}
        disabled={false}
        sendDisabled={!canSend}
        maxLength={MAX_COMMENT_TEXT_LENGTH}
        onChange={(value) => {
          setSendError(undefined);
          setMessage(value);
        }}
        onSubmit={(event) => {
          event.preventDefault();
          void send().catch(() => {
            /* Retired draft; preserve the authored input. */
          });
        }}
        actions={[
          {
            id: "annotate",
            label: "Screenshot",
            icon: <Camera className="size-4" />,
            disabled:
              blocked ||
              Boolean(attempt || annotation.frame || annotation.capturing),
            preserveFocus: true,
            onClick: () => {
              events.emit("stopOrbitInertia", undefined);
              void annotation.start();
            },
          },
          ...(!annotation.frame && (annotation.capturing || annotation.error)
            ? [
                {
                  id: "cancel-annotation",
                  label: "Cancel annotation capture",
                  icon: <X className="size-4" />,
                  preserveFocus: true,
                  onClick: annotation.cancel,
                },
              ]
            : []),
        ]}
        content={
          <>
            {first && (
              <p className="text-xs text-muted-foreground">
                Your first message is public and visible to anyone who can view
                this project.
              </p>
            )}
            {annotation.capturing && (
              <p role="status" className="text-xs">
                Capturing scene…
              </p>
            )}
            {annotation.error && (
              <p role="alert" className="text-xs text-destructive">
                {annotation.error} Your draft is still here.
              </p>
            )}
            {(attempt ||
              deletedPin ||
              submission.recoveryCopies.length > 0) && (
              <CommentRecovery
                submission={submission}
                onRetry={() => void retryOriginal()}
              />
            )}
            {!attempt && !deletedPin && sendError && (
              <p role="alert" className="text-xs text-destructive">
                {sendError}
              </p>
            )}
          </>
        }
      />
    </div>
  );
}
