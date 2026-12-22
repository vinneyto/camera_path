"use client";

import { CommentDispatchBlockedError } from "@camera-path/actions/mutations/comment-pins/comment-dispatch-blocked-error";
import { useSceneWriteGuard } from "@camera-path/actions/use-scene-write-guard";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import type { CommentProjectLink } from "@camera-path/types/api";
import {
  MAX_COMMENT_TEXT_LENGTH,
  type MobilePointSelection,
} from "@camera-path/types/editor-state";
import { MessageComposer } from "@camera-path/ui-kit/message-composer";
import { X } from "lucide-react";
import { useRef, useState, type Ref } from "react";
import { CommentAttachmentMenu } from "../comments/comment-attachment-menu";
import { CommentProjectDraft } from "../comments/comment-project-draft";
import { CommentRecovery } from "../comments/comment-recovery";
import { useBrowserCommentSubmit } from "../comments/use-browser-comment-submit";
import { CommentSubmissionReview } from "../comments/comment-submission-review";
import { COMMENT_SEND_ERRORS } from "../comments/comment-file-limits";
import type { useCommentAnnotation } from "../comments/use-comment-annotation";
import { useCommentFileDraft } from "../comments/use-comment-file-draft";
import type {
  CommentLinkEdit,
  CommentSubmission,
} from "../comments/use-comment-submission";

export function MobileCommentComposer({
  selection,
  submission,
  annotation,
  inputRef,
  blocked,
  hidden,
  menuZIndex,
}: {
  selection: MobilePointSelection;
  submission: CommentSubmission<MobilePointSelection>;
  annotation: ReturnType<typeof useCommentAnnotation>;
  inputRef?: Ref<HTMLTextAreaElement>;
  blocked: boolean;
  hidden: boolean;
  menuZIndex: number;
}) {
  const { events } = useViewportServices();
  const [message, setMessage] = useState(() =>
    selection.kind === "surface" ? (selection.browserDraft?.text ?? "") : "",
  );
  const [sendError, setSendError] = useState<string>();
  const [projectLink, setProjectLink] = useState<CommentProjectLink>();
  const attachmentTrigger = useRef<HTMLButtonElement>(null);
  const { attempt, deletedPin, review } = submission;
  const reviewingThisPin = submission.isReviewTarget(selection);
  if (
    reviewingThisPin &&
    review?.unavailableLink &&
    projectLink &&
    projectLink.project_id === review.submission.body.linked_project_id &&
    projectLink.name !== "Unavailable project"
  )
    setProjectLink({ ...projectLink, name: "Unavailable project" });
  const attachmentsLocked =
    blocked || submission.ownsAttempt(selection) || reviewingThisPin;
  const files = useCommentFileDraft(
    attachmentsLocked,
    () => setSendError(undefined),
    attachmentTrigger,
  );
  const text = message.trim();
  const canSend =
    !blocked &&
    !attempt &&
    !review &&
    !files.blocked &&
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
      const result = await submission.submit(
        selection,
        text,
        attachment,
        files.uploads,
        projectLink?.project_id,
      );
      if (result === "saved") {
        setMessage((current) => (current.trim() === text ? "" : current));
        annotation.cancel();
        files.clear();
        setProjectLink(undefined);
      } else if (
        result !== "project-unavailable" &&
        result in COMMENT_SEND_ERRORS
      ) {
        setSendError(
          COMMENT_SEND_ERRORS[result as keyof typeof COMMENT_SEND_ERRORS],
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
    const result = await submission.retry();
    if (result === "saved" && sameThread) {
      setMessage((current) => (current.trim() === original ? "" : current));
      annotation.cancel();
      if (files.uploads === attempt?.submission.body.file_attachments)
        files.clear();
      if (
        projectLink?.project_id === attempt?.submission.body.linked_project_id
      )
        setProjectLink(undefined);
    } else if (result === "conflict") setSendError(COMMENT_SEND_ERRORS[result]);
  }

  async function sendRecoveredComment(repair?: CommentLinkEdit) {
    setSendError(undefined);
    const body = review?.submission.body;
    const result = await submission.sendReviewedComment(selection, repair);
    if (
      result === "saved" &&
      body &&
      body.file_attachments === files.uploads &&
      body.linked_project_id === projectLink?.project_id &&
      text === body.text
    ) {
      setMessage((current) => (current.trim() === body.text ? "" : current));
      files.clear();
      setProjectLink(undefined);
      annotation.cancel();
    } else if (
      !repair &&
      result &&
      result !== "project-unavailable" &&
      result in COMMENT_SEND_ERRORS
    ) {
      setSendError(
        COMMENT_SEND_ERRORS[result as keyof typeof COMMENT_SEND_ERRORS],
      );
    }
    return result;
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
        inlineActions={
          <CommentAttachmentMenu
            triggerRef={attachmentTrigger}
            locked={hidden || attachmentsLocked}
            screenshotDisabled={Boolean(
              attempt || annotation.frame || annotation.capturing,
            )}
            fileDisabled={files.pickerDisabled}
            onScreenshot={() => {
              events.emit("stopOrbitInertia", undefined);
              void annotation.start();
            }}
            onScreenshotFocus={() =>
              attachmentTrigger.current?.form
                ?.querySelector("textarea")
                ?.focus({ preventScroll: true })
            }
            onFile={files.open}
            project={projectLink}
            onProject={(next) => {
              setSendError(undefined);
              setProjectLink(next);
            }}
            menuZIndex={menuZIndex}
          />
        }
        actions={
          !annotation.frame && (annotation.capturing || annotation.error)
            ? [
                {
                  id: "cancel-annotation",
                  label: "Cancel annotation capture",
                  icon: <X className="size-4" />,
                  preserveFocus: true,
                  onClick: annotation.cancel,
                },
              ]
            : []
        }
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
            {files.content}
            {projectLink && (
              <CommentProjectDraft
                name={projectLink.name}
                locked={attachmentsLocked}
                onRemove={() => {
                  attachmentTrigger.current?.focus({ preventScroll: true });
                  setSendError(undefined);
                  setProjectLink(undefined);
                }}
              />
            )}
            {review && (
              <CommentSubmissionReview
                review={review}
                disabled={blocked}
                pending={submission.isSubmitting(selection)}
                onSend={
                  reviewingThisPin
                    ? () => void sendRecoveredComment()
                    : undefined
                }
                onRepair={
                  reviewingThisPin && !hidden ? sendRecoveredComment : undefined
                }
                onDiscard={submission.discardReview}
              />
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
