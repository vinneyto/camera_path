"use client";

import { CommentDispatchBlockedError } from "@camera-path/actions/mutations/comment-pins/comment-dispatch-blocked-error";
import { useSceneWriteGuard } from "@camera-path/actions/use-scene-write-guard";
import { ApiError } from "@camera-path/api/client/orval-fetch";
import { useCommentThread } from "@camera-path/api/resources/use-comment-thread";
import {
  useSceneReviewActive,
  useSceneReviewAvailable,
} from "@camera-path/store";
import type { CommentPin, CommentProjectLink } from "@camera-path/types/api";
import {
  MAX_COMMENT_TEXT_LENGTH,
  type DesktopCommentSelection,
} from "@camera-path/types/editor-state";
import { Button } from "@camera-path/ui-kit";
import { MessageComposer } from "@camera-path/ui-kit/message-composer";
import { X } from "lucide-react";
import {
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { CommentHistory } from "../comments/comment-history";
import { CommentAttachmentMenu } from "../comments/comment-attachment-menu";
import { CommentProjectDraft } from "../comments/comment-project-draft";
import { CommentSceneReviewButton } from "../comments/comment-scene-review-button";
import { CommentScreenshotButton } from "../comments/comment-screenshot-button";
import { DesktopAnnotationLayer } from "./desktop-annotation-layer";
import {
  DesktopCommentPanel,
  type DesktopCommentPanelProps,
} from "./desktop-comment-panel";
import { CommentRecovery } from "../comments/comment-recovery";
import { createGroupDraftRecovery } from "../comments/create-group-draft-recovery";
import { CommentSubmissionReview } from "../comments/comment-submission-review";
import { COMMENT_SEND_ERRORS } from "../comments/comment-file-limits";
import { useCommentAnnotation } from "../comments/use-comment-annotation";
import { useCommentDraftRevision } from "../comments/use-comment-draft-revision";
import { useBrowserCommentSubmit } from "../comments/use-browser-comment-submit";
import { useCommentFileDraft } from "../comments/use-comment-file-draft";
import type {
  CommentLinkEdit,
  CommentSubmission,
} from "../comments/use-comment-submission";

interface DesktopCommentThreadProps {
  selection: DesktopCommentSelection;
  pin: CommentPin | undefined;
  canEdit: boolean;
  carriedDraft: boolean;
  submission: CommentSubmission<DesktopCommentSelection>;
  isSaveHandoff: () => boolean;
  panel: Omit<DesktopCommentPanelProps, "children" | "onEscape" | "dockLocked">;
  deleteError?: string;
}

export function DesktopCommentThread({
  selection,
  pin,
  canEdit,
  carriedDraft,
  submission,
  isSaveHandoff,
  panel,
  deleteError,
}: DesktopCommentThreadProps) {
  const pinId = selection.kind === "comment" ? selection.id : undefined;
  const history = useCommentThread(pinId, canEdit);
  const { attempt, deletedPin, review: replyReview } = submission;
  const draft = useCommentDraftRevision();
  const annotation = useCommentAnnotation(selection, draft.change);
  const review = useSceneReviewActive();
  const canReview = useSceneReviewAvailable();
  const annotating = Boolean(
    annotation.frame || annotation.capturing || annotation.error,
  );
  const [message, setMessage] = useState(() =>
    selection.kind === "surface" ? (selection.browserDraft?.text ?? "") : "",
  );
  const [sendError, setSendError] = useState<string>();
  const [projectLink, setProjectLink] = useState<CommentProjectLink>();
  const attachmentTrigger = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // The overlay keys this component per selection. Don't rearm on a refresh or send.
  const focusPending = useRef(true);
  const missing =
    history.error instanceof ApiError &&
    history.error.status === 404 &&
    !history.legacyPublicFallback;
  const thread =
    !missing && (canEdit || !history.isError) && history.data?.status === 200
      ? history.data.data
      : undefined;
  const submitting = submission.isSubmitting(selection);
  const disabled = submitting || (pinId !== undefined && !thread);
  const reviewingThisPin = submission.isReviewTarget(selection);
  if (
    reviewingThisPin &&
    replyReview?.unavailableLink &&
    projectLink &&
    projectLink.project_id === replyReview.submission.body.linked_project_id &&
    projectLink.name !== "Unavailable project"
  )
    setProjectLink({ ...projectLink, name: "Unavailable project" });
  const attachmentsLocked =
    !!review ||
    disabled ||
    submission.locksAttachments(selection) ||
    reviewingThisPin;
  const files = useCommentFileDraft(
    attachmentsLocked,
    () => {
      draft.change();
      setSendError(undefined);
    },
    attachmentTrigger,
  );
  const hasDraft = Boolean(
    message || projectLink || files.uploads || files.blocked || annotating,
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
  useLayoutEffect(() => {
    if (!canEdit) return;
    return submission.registerComposer(
      selection,
      draft.isCurrent,
      (version, _deleted, savedPlacement) => {
        if (savedPlacement && !draft.isCurrent(version))
          return groupDraft.retainEditsAfterSave(savedPlacement);
        if (!draft.isCurrent(version))
          return hasDraft || draft.hasUnrenderedEdits();
        draft.change();
        setMessage("");
        annotation.cancel();
        files.clear();
        setProjectLink(undefined);
        return false;
      },
      groupDraft,
    );
  });
  const blocksSend =
    Boolean(attempt?.pending) ||
    submission.blocks(
      selection,
      message.trim(),
      files.uploads,
      projectLink?.project_id,
    );
  const incompleteAnnotation =
    !attempt &&
    ((annotating && !annotation.frame) || Boolean(annotation.draft));
  const shouldSkipFocus = useEffectEvent(isSaveHandoff);

  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input || !focusPending.current) return;
    if (shouldSkipFocus()) {
      focusPending.current = false;
      return;
    }
    if (!disabled) {
      focusPending.current = false;
      input.focus({ preventScroll: true });
      return;
    }

    const doc = input.ownerDocument;
    const cancelFocus = () => {
      focusPending.current = false;
    };
    // Cancel even if focus eventually returns to where it started.
    doc.addEventListener("focusin", cancelFocus);
    doc.addEventListener("focusout", cancelFocus);
    doc.defaultView?.addEventListener("blur", cancelFocus);
    return () => {
      doc.removeEventListener("focusin", cancelFocus);
      doc.removeEventListener("focusout", cancelFocus);
      doc.defaultView?.removeEventListener("blur", cancelFocus);
    };
  }, [canEdit, disabled]);

  function changeMessage(value: string) {
    if (disabled) return;
    if (value.trim() !== message.trim()) setSendError(undefined);
    draft.change("text");
    setMessage(value);
  }

  const allowed = useSceneWriteGuard();
  async function send() {
    if (
      !allowed() ||
      !canEdit ||
      review ||
      disabled ||
      blocksSend ||
      incompleteAnnotation ||
      files.blocked
    )
      return "blocked";
    setSendError(undefined);
    annotation.setError(undefined);
    try {
      const attachment = attempt ? undefined : annotation.encode();
      const result = await submission.submit(
        selection,
        draft.version,
        message.trim(),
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
  useBrowserCommentSubmit(selection, canEdit, send);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void send().catch(() => {
      /* Retired draft; preserve the authored input. */
    });
  }

  function closeAnnotation() {
    annotation.cancel();
    inputRef.current?.focus({ preventScroll: true });
  }

  async function retryOriginal() {
    if (!blocksSend) return send();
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
    <>
      {canEdit && annotation.frame && (
        <DesktopAnnotationLayer
          panelSide={panel.side}
          frame={annotation.frame}
          annotation={annotation}
          locked={
            Boolean(attempt && !attempt.groupContact) || attachmentsLocked
          }
          onClose={closeAnnotation}
        />
      )}
      <DesktopCommentPanel
        {...panel}
        // The visible background and marker overlay share the frozen camera.
        // Do not move the dock until capture/drawing finishes.
        dockLocked={
          canEdit && Boolean(annotation.capturing || annotation.frame)
        }
        onEscape={canEdit && annotating ? closeAnnotation : undefined}
      >
        {canEdit && deleteError && (
          <p
            role="alert"
            className="shrink-0 px-3 pt-2 text-xs text-destructive"
          >
            {deleteError}
          </p>
        )}
        {thread ? (
          <CommentHistory
            thread={thread}
            publicProjectId={history.publicProjectId}
          />
        ) : !canEdit &&
          !missing &&
          pin &&
          (!history.isError || history.legacyPublicFallback) ? (
          <p className="min-h-0 overflow-y-auto p-3 whitespace-pre-wrap wrap-anywhere text-sm">
            {pin.text}
          </p>
        ) : (
          <div className="min-h-0 flex-1" />
        )}
        {pinId !== undefined && history.isPending && (
          <p role="status" className="p-3 text-xs text-muted-foreground">
            Loading comment thread…
          </p>
        )}
        {history.isError && !history.legacyPublicFallback && (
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
        {canReview && selection.kind === "comment" && thread && (
          <CommentSceneReviewButton
            selection={selection}
            canApply={canEdit}
            disabled={disabled || annotating || Boolean(attempt?.pending)}
            captureApplyGuard={annotation.captureApplyGuard}
          />
        )}
        {canEdit && (
          <MessageComposer
            splitControls
            inputRef={inputRef}
            message={message}
            onChange={changeMessage}
            onSubmit={submit}
            disabled={disabled}
            sendDisabled={
              !!review || blocksSend || incompleteAnnotation || files.blocked
            }
            inlineActions={
              <CommentAttachmentMenu
                // Keep outside clicks on the panel instead of the Canvas behind it.
                modal={false}
                triggerRef={attachmentTrigger}
                locked={attachmentsLocked}
                fileDisabled={files.pickerDisabled}
                onFile={files.open}
                project={projectLink}
                onProject={(next) => {
                  draft.change("projectLink");
                  setSendError(undefined);
                  setProjectLink(next);
                }}
              />
            }
            beforeSendAction={
              <CommentScreenshotButton
                disabled={Boolean(
                  attachmentsLocked ||
                  (attempt && !attempt.groupContact) ||
                  annotation.frame ||
                  annotation.capturing,
                )}
                onCapture={() => void annotation.start()}
              />
            }
            actions={
              !annotation.frame && annotating
                ? [
                    {
                      id: "cancel-annotation",
                      label: "Cancel annotation capture",
                      icon: <X className="size-4" />,
                      onClick: closeAnnotation,
                    },
                  ]
                : []
            }
            label="Comment message"
            placeholder={
              pinId ? "Reply to this pin…" : "Leave a note on this pin…"
            }
            sendLabel="Send comment"
            submitOnEnter
            maxLength={MAX_COMMENT_TEXT_LENGTH}
            content={
              <>
                {carriedDraft && hasDraft && (
                  <p role="status" className="text-xs text-muted-foreground">
                    Your unsent draft is now a reply to this pin.
                  </p>
                )}
                {pinId === undefined && (
                  <p className="text-xs text-muted-foreground">
                    Your first message is public and visible to anyone who can
                    view this project.
                  </p>
                )}
                {annotation.capturing && (
                  <p role="status" className="text-xs">
                    Capturing scene…
                  </p>
                )}
                {annotation.frame && (
                  <p className="text-xs text-muted-foreground">
                    The screenshot and drawing are visible to anyone who can
                    view this project.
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
                {replyReview && (
                  <CommentSubmissionReview
                    review={replyReview}
                    disabled={!!review || (pinId !== undefined && !thread)}
                    pending={submitting}
                    onSend={
                      reviewingThisPin
                        ? () => void sendRecoveredComment()
                        : undefined
                    }
                    onRepair={
                      reviewingThisPin ? sendRecoveredComment : undefined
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
                      !replyReview &&
                      selection.kind === "surface" &&
                      selection.placementCurrent &&
                      !selection.browserDraft
                        ? (id) => submission.restoreEditedDraft(id, selection)
                        : undefined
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
        )}
      </DesktopCommentPanel>
    </>
  );
}
