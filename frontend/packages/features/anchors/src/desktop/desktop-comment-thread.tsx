"use client";

import { CommentDispatchBlockedError } from "@camera-path/actions/mutations/comment-pins/comment-dispatch-blocked-error";
import { ApiError } from "@camera-path/api/client/orval-fetch";
import { useCommentThread } from "@camera-path/api/resources/use-comment-thread";
import { useCommentScenePreview } from "@camera-path/store";
import type { CommentPin } from "@camera-path/types/api";
import {
  MAX_COMMENT_TEXT_LENGTH,
  type DesktopCommentSelection,
} from "@camera-path/types/editor-state";
import { Button } from "@camera-path/ui-kit";
import { MessageComposer } from "@camera-path/ui-kit/message-composer";
import { Camera, X } from "lucide-react";
import {
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { SceneCommentHistory } from "../comments/scene-comment-history";
import { DesktopAnnotationLayer } from "./desktop-annotation-layer";
import {
  DesktopCommentPanel,
  type DesktopCommentPanelProps,
} from "./desktop-comment-panel";
import { CommentRecovery } from "../comments/comment-recovery";
import { CommentReplyReview } from "../comments/comment-reply-review";
import { COMMENT_SEND_ERRORS } from "../comments/comment-file-limits";
import { useCommentAnnotation } from "../comments/use-comment-annotation";
import { useCommentFileDraft } from "../comments/use-comment-file-draft";
import { useBrowserCommentSubmit } from "../comments/use-browser-comment-submit";
import type { CommentSubmission } from "../comments/use-comment-submission";

interface DesktopCommentThreadProps {
  selection: DesktopCommentSelection;
  pin: CommentPin | undefined;
  canEdit: boolean;
  submission: CommentSubmission<DesktopCommentSelection>;
  isSaveHandoff: () => boolean;
  panel: Omit<DesktopCommentPanelProps, "children" | "onEscape" | "dockLocked">;
  deleteError?: string;
}

export function DesktopCommentThread({
  selection,
  pin,
  canEdit,
  submission,
  isSaveHandoff,
  panel,
  deleteError,
}: DesktopCommentThreadProps) {
  const pinId = selection.kind === "comment" ? selection.id : undefined;
  const history = useCommentThread(pinId, canEdit);
  const preview = useCommentScenePreview();
  const previewing = Boolean(preview);
  const { attempt, deletedPin, review } = submission;
  const annotation = useCommentAnnotation();
  const annotating = Boolean(
    annotation.frame || annotation.capturing || annotation.error,
  );
  const [message, setMessage] = useState(() =>
    selection.kind === "surface" ? (selection.browserDraft?.text ?? "") : "",
  );
  const [sendError, setSendError] = useState<string>();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // The overlay keys this component per selection. Don't rearm on a refresh or send.
  const focusPending = useRef(true);
  const missing =
    !preview?.restoring &&
    history.error instanceof ApiError &&
    history.error.status === 404;
  const thread =
    !missing && history.data?.status === 200 ? history.data.data : undefined;
  const submitting = submission.isSubmitting(selection);
  const disabled = previewing || submitting || (pinId !== undefined && !thread);
  const reviewingThisPin = submission.isReviewTarget(selection);
  const files = useCommentFileDraft(
    disabled || submission.ownsAttempt(selection) || reviewingThisPin,
    () => setSendError(undefined),
  );
  const blocksSend =
    Boolean(attempt?.pending) ||
    submission.blocks(selection, message.trim(), files.uploads);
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
    setMessage(value);
  }

  async function send(assertDispatch?: () => void) {
    if (
      !canEdit ||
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
      const hasAttachments =
        attachment ||
        attempt?.submission.body.annotation ||
        files.uploads?.length;
      const result = await submission.submit(
        selection,
        message.trim(),
        attachment,
        files.uploads,
        assertDispatch,
      );
      if (result === "saved" || (result === "deleted" && !hasAttachments)) {
        setMessage("");
        annotation.cancel();
        files.clear();
      } else if (result in COMMENT_SEND_ERRORS) {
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
    void send();
  }

  function closeAnnotation() {
    annotation.cancel();
    inputRef.current?.focus({ preventScroll: true });
  }

  function startAnnotation() {
    void annotation.start();
    inputRef.current?.focus({ preventScroll: true });
  }

  async function retryOriginal() {
    if (!blocksSend) return send();
    const sameThread = submission.ownsAttempt(selection);
    const result = await submission.retry();
    if (result === "saved" && sameThread) {
      if (attempt?.submission.body.annotation) annotation.cancel();
      if (files.uploads === attempt?.submission.body.file_attachments)
        files.clear();
    } else if (result === "conflict")
      setSendError(COMMENT_SEND_ERRORS.conflict);
  }

  async function sendRecoveredReply() {
    setSendError(undefined);
    const body = review?.submission.body;
    const result = await submission.sendReviewedReply(selection);
    if (
      result === "saved" &&
      body &&
      body.file_attachments === files.uploads &&
      message.trim() === body.text
    ) {
      setMessage("");
      files.clear();
      annotation.cancel();
    } else if (result && result in COMMENT_SEND_ERRORS) {
      setSendError(
        COMMENT_SEND_ERRORS[result as keyof typeof COMMENT_SEND_ERRORS],
      );
    }
  }

  if (!canEdit) {
    return (
      <DesktopCommentPanel {...panel}>
        {pin && (
          <p className="min-h-0 overflow-y-auto p-3 whitespace-pre-wrap wrap-anywhere text-sm">
            {pin.text}
          </p>
        )}
      </DesktopCommentPanel>
    );
  }

  return (
    <>
      {annotation.frame && (
        <DesktopAnnotationLayer
          panelSide={panel.side}
          frame={annotation.frame}
          annotation={annotation}
          locked={Boolean(attempt) || reviewingThisPin}
          onClose={closeAnnotation}
        />
      )}
      <DesktopCommentPanel
        {...panel}
        closeLocked={preview?.restoring}
        onDelete={previewing ? undefined : panel.onDelete}
        // The visible background and marker overlay share the frozen camera.
        // Do not move the dock until capture/drawing finishes.
        dockLocked={Boolean(annotation.capturing || annotation.frame)}
        onEscape={annotating ? closeAnnotation : undefined}
      >
        {deleteError && (
          <p
            role="alert"
            className="shrink-0 px-3 pt-2 text-xs text-destructive"
          >
            {deleteError}
          </p>
        )}
        {thread ? (
          <SceneCommentHistory
            key={thread.pin.id}
            thread={thread}
            disabled={
              annotating || submitting || panel.deleting || Boolean(attempt)
            }
          />
        ) : (
          <div className="min-h-0 flex-1" />
        )}
        {pinId !== undefined && history.isPending && (
          <p role="status" className="p-3 text-xs text-muted-foreground">
            Loading comment thread…
          </p>
        )}
        {history.isError && !preview?.restoring && (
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
          inputRef={inputRef}
          message={message}
          onChange={changeMessage}
          onSubmit={submit}
          disabled={disabled}
          sendDisabled={blocksSend || incompleteAnnotation || files.blocked}
          actions={[
            {
              id: "annotate",
              label: "Screenshot",
              icon: <Camera className="size-4" />,
              onClick: startAnnotation,
              disabled: Boolean(
                previewing ||
                attempt ||
                reviewingThisPin ||
                annotation.frame ||
                annotation.capturing,
              ),
            },
            files.action,
            ...(!annotation.frame && annotating
              ? [
                  {
                    id: "cancel-annotation",
                    label: "Cancel annotation capture",
                    icon: <X className="size-4" />,
                    onClick: closeAnnotation,
                  },
                ]
              : []),
          ]}
          label="Comment message"
          placeholder={
            pinId ? "Reply to this pin…" : "Leave a note on this pin…"
          }
          sendLabel="Send comment"
          submitOnEnter
          maxLength={MAX_COMMENT_TEXT_LENGTH}
          content={
            <>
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
                  The screenshot and drawing are visible only to editors.
                </p>
              )}
              {annotation.error && (
                <p role="alert" className="text-xs text-destructive">
                  {annotation.error} Your draft is still here.
                </p>
              )}
              {files.content}
              {review && (
                <CommentReplyReview
                  review={review}
                  disabled={disabled}
                  onSend={
                    reviewingThisPin
                      ? () => void sendRecoveredReply()
                      : undefined
                  }
                  onDiscard={submission.discardReview}
                />
              )}
              {attempt || deletedPin ? (
                <CommentRecovery
                  attempt={attempt}
                  deletedPin={deletedPin}
                  onDismiss={submission.dismissDeletedPin}
                  onRetry={() => void retryOriginal()}
                />
              ) : (
                sendError && (
                  <p role="alert" className="text-xs text-destructive">
                    {sendError}
                  </p>
                )
              )}
            </>
          }
        />
      </DesktopCommentPanel>
    </>
  );
}
