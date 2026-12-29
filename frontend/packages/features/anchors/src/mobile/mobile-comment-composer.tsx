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
import { useLayoutEffect, useRef, useState, type Ref } from "react";
import { CommentAttachmentMenu } from "../comments/comment-attachment-menu";
import { CommentProjectDraft } from "../comments/comment-project-draft";
import { CommentRecovery } from "../comments/comment-recovery";
import { createGroupDraftRecovery } from "../comments/create-group-draft-recovery";
import { CommentScreenshotButton } from "../comments/comment-screenshot-button";
import { useBrowserCommentSubmit } from "../comments/use-browser-comment-submit";
import { CommentSubmissionReview } from "../comments/comment-submission-review";
import { COMMENT_SEND_ERRORS } from "../comments/comment-file-limits";
import type { useCommentAnnotation } from "../comments/use-comment-annotation";
import type { useCommentDraftRevision } from "../comments/use-comment-draft-revision";
import { useCommentFileDraft } from "../comments/use-comment-file-draft";
import type {
  CommentLinkEdit,
  CommentSubmission,
} from "../comments/use-comment-submission";

export function MobileCommentComposer({
  selection,
  submission,
  draft,
  carriedDraft,
  annotation,
  inputRef,
  blocked,
  hidden,
  menuZIndex,
}: {
  selection: MobilePointSelection;
  submission: CommentSubmission<MobilePointSelection>;
  draft: ReturnType<typeof useCommentDraftRevision>;
  carriedDraft?: boolean;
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
    blocked || submission.locksAttachments(selection) || reviewingThisPin;
  const files = useCommentFileDraft(
    attachmentsLocked,
    () => {
      draft.change();
      setSendError(undefined);
    },
    attachmentTrigger,
  );
  const hasDraft = Boolean(
    message ||
    projectLink ||
    files.uploads ||
    files.blocked ||
    annotation.frame ||
    annotation.capturing,
  );
  const groupDraft = createGroupDraftRecovery({
    draft,
    text: message,
    projectLink,
    files,
    annotation,
    replaceTextAndLink(text, link) {
      setMessage(text);
      setProjectLink(link);
    },
  });
  useLayoutEffect(() =>
    submission.registerComposer(
      selection,
      draft.isCurrent,
      (version, deleted, savedPlacement) => {
        if (savedPlacement && !draft.isCurrent(version))
          return groupDraft.retainEditsAfterSave(savedPlacement);
        if (!draft.isCurrent(version))
          return hasDraft || draft.hasUnrenderedEdits();
        if (!deleted) {
          draft.change();
          setMessage("");
          annotation.cancel();
          files.clear();
          setProjectLink(undefined);
        }
        return false;
      },
      groupDraft,
    ),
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
        draft.version,
        text,
        attachment,
        files.uploads,
        projectLink?.project_id,
      );
      if (result !== "project-unavailable" && result in COMMENT_SEND_ERRORS) {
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
    const result = await submission.retry();
    if (result === "conflict") setSendError(COMMENT_SEND_ERRORS[result]);
  }

  async function sendRecoveredComment(repair?: CommentLinkEdit) {
    setSendError(undefined);
    const result = await submission.sendReviewedComment(selection, repair);
    if (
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
        splitControls
        message={message}
        label="Comment text"
        placeholder={first ? "Write a comment" : "Reply to this pin…"}
        sendLabel="Send comment"
        inputRef={inputRef}
        disabled={false}
        sendDisabled={!canSend}
        maxLength={MAX_COMMENT_TEXT_LENGTH}
        onChange={(value) => {
          draft.change("text");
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
            fileDisabled={files.pickerDisabled}
            onFile={files.open}
            project={projectLink}
            onProject={(next) => {
              draft.change("projectLink");
              setSendError(undefined);
              setProjectLink(next);
            }}
            menuZIndex={menuZIndex}
          />
        }
        beforeSendAction={
          <CommentScreenshotButton
            disabled={Boolean(
              hidden ||
              attachmentsLocked ||
              (attempt && !attempt.groupContact) ||
              annotation.frame ||
              annotation.capturing,
            )}
            onCapture={() =>
              void annotation.start(() =>
                events.emit("stopOrbitInertia", undefined),
              )
            }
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
            {carriedDraft && hasDraft && (
              <p role="status" className="text-xs text-muted-foreground">
                Your unsent draft is now a reply to this pin.
              </p>
            )}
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
                  draft.change("projectLink");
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
              submission.confirmedGroupSave ||
              submission.recoveryCopies.length > 0) && (
              <CommentRecovery
                submission={submission}
                onRetry={() => void retryOriginal()}
                preparingGroupDraft={
                  submission.ownsAttempt(selection) && groupDraft.busy
                }
                onRestoreEditedDraft={
                  !hasDraft &&
                  !attempt &&
                  !review &&
                  !blocked &&
                  selection.kind === "surface" &&
                  (selection.placementCurrent || !selection.hit.preview) &&
                  !selection.browserDraft
                    ? (id) => submission.restoreEditedDraft(id, selection)
                    : undefined
                }
                restoreOrdinarySurface={
                  selection.kind === "surface" && !selection.placementCurrent
                }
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
