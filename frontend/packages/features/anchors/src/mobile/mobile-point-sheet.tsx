"use client";

import { useSceneObjectActionMutation } from "@camera-path/actions";
import { useCommentPinMutation } from "@camera-path/actions/mutations/comment-pins/use-comment-pin-mutation";
import { ApiError } from "@camera-path/api/client/orval-fetch";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useSceneModels } from "@camera-path/api/resources";
import {
  useHasPendingSceneProposal,
  usePendingScenePreview,
  useSceneReviewActive,
  useSceneReviewAvailable,
} from "@camera-path/store";
import { useOnSceneWriteRetirement } from "@camera-path/actions/use-on-scene-write-retirement";
import { useSceneWriteGuard } from "@camera-path/actions/use-scene-write-guard";
import { useCommentPins } from "@camera-path/api/resources/use-comment-pins";
import { useCommentThread } from "@camera-path/api/resources/use-comment-thread";
import {
  mapTimelineCommentPoint,
  useTimelineCommentOffsets,
} from "@camera-path/scene-runtime/viewport/timeline-comment-offsets";
import type { PointFrame } from "@camera-path/scene-runtime/viewport/viewport-provider";
import type { MobilePointSelection } from "@camera-path/types/editor-state";
import {
  Button,
  ConfirmationDialog,
  CONTEXT_MENU_Z_INDEX,
  ContextMenu,
} from "@camera-path/ui-kit";
import { MessageComposer } from "@camera-path/ui-kit/message-composer";
import { Ellipsis, Trash2, X } from "lucide-react";
import { useRef, useState, type Ref } from "react";
import { createPortal, flushSync } from "react-dom";
import { CommentHistory } from "../comments/comment-history";
import { CommentSceneReviewButton } from "../comments/comment-scene-review-button";
import { useCommentAnnotation } from "../comments/use-comment-annotation";
import { useCommentDraftRevision } from "../comments/use-comment-draft-revision";
import type { CommentSubmission } from "../comments/use-comment-submission";
import { MOBILE_POINT_MARKER_SELECTED_HALF_EXTENT } from "../constants";
import { MobileAnnotationLayer } from "./mobile-annotation-layer";
import { MobileCommentComposer } from "./mobile-comment-composer";
import { usePointSheetPosition } from "./use-point-sheet-position";

// Clear the standard portaled app dialogs as well as the scene controls.
const SHEET_Z_INDEX = CONTEXT_MENU_Z_INDEX + 3;

export function MobilePointSheet({
  selection,
  submission,
  carriedDraft,
  onClose,
  inputRef,
  onFrameChange,
}: {
  selection: MobilePointSelection;
  submission: CommentSubmission<MobilePointSelection>;
  carriedDraft?: boolean;
  onClose: () => void;
  inputRef?: Ref<HTMLTextAreaElement>;
  onFrameChange?: (frame: PointFrame | null) => void;
}) {
  const { canEdit } = useAuth();
  const review = useSceneReviewActive();
  const canReview = useSceneReviewAvailable();
  const allowed = useSceneWriteGuard();
  const ref = useRef<HTMLElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  const savedCommentInput = useRef<HTMLTextAreaElement>(null);
  const models = useSceneModels();
  const pins = useCommentPins(true);
  const comment = useCommentPinMutation();
  const object = useSceneObjectActionMutation();
  const [editDraft, setEditDraft] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  useOnSceneWriteRetirement(() => setConfirmDelete(false));
  const draft = useCommentDraftRevision();
  const annotation = useCommentAnnotation(selection, draft.change);
  const drawing = canEdit && Boolean(annotation.frame);
  const mutating = comment.isPending || object.isPending;
  const sending = submission.isSubmitting(selection);
  const busy = mutating || sending;

  const surface = selection.kind === "surface" ? selection : null;
  const dropOffsets = useTimelineCommentOffsets();
  const pinId = selection.kind === "comment" ? selection.id : undefined;
  const history = useCommentThread(pinId, canEdit);
  const missing =
    history.error instanceof ApiError &&
    history.error.status === 404 &&
    !history.legacyPublicFallback;
  const thread =
    !missing && (canEdit || !history.isError) && history.data?.status === 200
      ? history.data.data
      : undefined;
  const publicPin =
    pins.data?.status === 200
      ? pins.data.data.find((item) => item.id === pinId)
      : undefined;
  const pin =
    missing || (!canEdit && history.isError && !history.legacyPublicFallback)
      ? undefined
      : (thread?.pin ?? publicPin);
  const hasProposal = useHasPendingSceneProposal(pinId);
  const trajectoryPreview = usePendingScenePreview();
  const canCompare =
    canReview && !!pin && hasProposal && !drawing && editDraft === null;
  const comparisonDisabled = busy || Boolean(submission.attempt?.pending);
  const applyDisabled =
    comparisonDisabled || annotation.capturing || Boolean(annotation.error);
  const position = surface?.hit.position ?? pin?.position;
  const placement =
    surface?.hit.preview || pin?.preview_proposal_id
      ? undefined
      : (surface?.modelId ?? pin?.scene_object_id);
  usePointSheetPosition(
    ref,
    position &&
      mapTimelineCommentPoint(position, dropOffsets?.get(placement ?? "")),
    MOBILE_POINT_MARKER_SELECTED_HALF_EXTENT[selection.kind],
    onFrameChange,
    canCompare ? (comparisonDisabled ? "disabled" : "enabled") : undefined,
    canCompare &&
      !comparisonDisabled &&
      !!pinId &&
      !!trajectoryPreview?.trajectoryOwner?.pinIds.includes(pinId) &&
      !!trajectoryPreview.presentation.trajectory?.position_segments.length,
  );
  const model = models.data?.data.find((item) => item.id === surface?.modelId);
  const fallback = model?.primitive
    ? "Primitive"
    : model?.format === "glb"
      ? "3D model"
      : model?.format
        ? "Gaussian splat"
        : "Scene object";
  const name = surface ? model?.name.trim() || fallback : "Comment pin";
  const removeLabel = surface ? "Delete object" : "Delete comment pin";
  const error = comment.error ?? object.error;

  async function saveEdit() {
    const text = editDraft?.trim();
    if (!allowed() || !canEdit || !text || busy || !pin) return;
    await comment.mutateAsync({ kind: "update", id: pin.id, text });
    endEdit();
  }

  function endEdit() {
    setEditDraft(null);
    closeButton.current?.focus({ preventScroll: true });
  }

  function editFirstNote(text: string) {
    return (
      <button
        type="button"
        className="block min-h-10 w-full whitespace-pre-wrap rounded-xl border border-input px-2.5 py-2 text-left text-base wrap-anywhere shadow-xs focus-visible:outline-2 focus-visible:outline-ring"
        disabled={busy || !!review}
        onClick={() => {
          // Mount the prefilled editor and focus in the same gesture for iOS.
          flushSync(() => setEditDraft(text));
          savedCommentInput.current?.focus({ preventScroll: true });
        }}
      >
        <span className="sr-only">Edit comment: </span>
        {text}
      </button>
    );
  }

  async function remove() {
    if (!allowed() || busy || !canEdit) return;
    if (surface && model) {
      await object.mutateAsync({ type: "remove", cloudId: model.id });
    } else if (pin) {
      await comment.mutateAsync({ kind: "delete", id: pin.id });
    } else {
      return;
    }
    onClose();
  }

  if (typeof document === "undefined") return null;

  return (
    <>
      {canEdit && annotation.frame && (
        <MobileAnnotationLayer
          frame={annotation.frame}
          annotation={annotation}
          locked={
            Boolean(submission.attempt && !submission.attempt.groupContact) ||
            submission.locksAttachments(selection) ||
            submission.isReviewTarget(selection)
          }
          sheet={ref}
          onClose={annotation.cancel}
          sending={sending}
        />
      )}
      {createPortal(
        <section
          ref={ref}
          role="dialog"
          aria-label={name}
          onKeyDown={(event) => {
            if (
              event.key !== "Escape" ||
              event.defaultPrevented ||
              review ||
              busy ||
              confirmDelete
            )
              return;
            event.stopPropagation();
            if (drawing || annotation.capturing || annotation.error)
              annotation.cancel();
            else if (editDraft !== null) endEdit();
            else onClose();
          }}
          className="mobile-point-sheet fixed bottom-0 left-0 flex max-h-[100dvh] w-full flex-col overflow-hidden rounded-t-2xl border bg-background text-foreground shadow-xl"
          style={{ zIndex: SHEET_Z_INDEX }}
        >
          <header
            className="shrink-0 pt-2"
            data-comment-history-collapsed={drawing || undefined}
          >
            <div
              aria-hidden="true"
              className="mx-auto mb-1 h-1 w-9 rounded-full bg-muted-foreground/30"
            />
            <div
              hidden={drawing}
              className="flex items-center justify-between gap-2 border-b px-3 py-2.5"
            >
              <h2 className="truncate text-xs font-semibold" title={name}>
                {name}
              </h2>
              <div className="flex shrink-0 items-center gap-1">
                {canEdit && pin && (
                  <Button
                    ref={moreButton}
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-10 text-destructive hover:text-destructive"
                    aria-label="Delete comment pin"
                    disabled={
                      busy || review || submission.ownsAttempt(selection)
                    }
                    onClick={() => {
                      if (!allowed()) return;
                      comment.reset();
                      setConfirmDelete(true);
                    }}
                  >
                    <Trash2 aria-hidden="true" className="size-4" />
                  </Button>
                )}
                {canEdit && !review && surface && model && (
                  <ContextMenu
                    label="More"
                    modal
                    zIndex={SHEET_Z_INDEX + 1}
                    enabled={!busy && !submission.ownsAttempt(selection)}
                    restoreFocusOnSelect={false}
                    onSelect={() => {
                      if (!allowed()) return;
                      comment.reset();
                      object.reset();
                      setConfirmDelete(true);
                    }}
                    trigger={
                      <Button
                        ref={moreButton}
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-10"
                        aria-label="More"
                        disabled={busy || submission.ownsAttempt(selection)}
                      >
                        <Ellipsis aria-hidden="true" className="size-4" />
                      </Button>
                    }
                    items={[
                      {
                        id: "delete",
                        label: removeLabel,
                        destructive: true,
                      },
                    ]}
                  />
                )}
                <Button
                  ref={closeButton}
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Close"
                  className="size-10"
                  onClick={onClose}
                  disabled={busy}
                >
                  <X aria-hidden="true" className="size-4" />
                </Button>
              </div>
            </div>
          </header>
          {pinId !== undefined && (
            <div
              hidden={drawing || editDraft !== null}
              className="flex min-h-0 max-h-[min(40dvh,17rem)] flex-col overflow-y-auto overscroll-contain"
            >
              {thread && thread.messages.length ? (
                <CommentHistory
                  thread={thread}
                  publicProjectId={history.publicProjectId}
                  editFirstNote={canEdit ? editFirstNote : undefined}
                  compact
                />
              ) : pin ? (
                <div className="p-3">
                  {canEdit ? (
                    editFirstNote(pin.text)
                  ) : (
                    <p className="whitespace-pre-wrap wrap-anywhere text-sm">
                      {pin.text}
                    </p>
                  )}
                </div>
              ) : null}
              {!thread &&
              !history.legacyPublicFallback &&
              (history.isError || history.isPending) ? (
                <div className="flex shrink-0 items-center gap-2 px-3 py-2 text-xs text-muted-foreground">
                  <p role="status">
                    {missing
                      ? "This comment no longer exists."
                      : history.isError
                        ? "Could not load the comment thread."
                        : "Loading comment thread…"}
                  </p>
                  {history.isError && !missing && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => void history.refetch()}
                    >
                      Retry
                    </Button>
                  )}
                </div>
              ) : (
                !pin && (
                  <p className="p-3 text-sm text-muted-foreground">
                    {pins.isPending
                      ? "Loading comment…"
                      : "Comment unavailable."}
                  </p>
                )
              )}
            </div>
          )}
          {canReview &&
            selection.kind === "comment" &&
            pin &&
            !drawing &&
            editDraft === null && (
              <CommentSceneReviewButton
                selection={selection}
                canApply={canEdit}
                disabled={applyDisabled}
                captureApplyGuard={annotation.captureApplyGuard}
              />
            )}
          {canEdit && (
            <MobileCommentComposer
              selection={selection}
              submission={submission}
              draft={draft}
              carriedDraft={carriedDraft}
              annotation={annotation}
              inputRef={inputRef}
              blocked={Boolean(
                review || mutating || (pinId !== undefined && !thread),
              )}
              hidden={editDraft !== null}
              menuZIndex={SHEET_Z_INDEX + 1}
            />
          )}
          {canEdit && editDraft !== null && (
            <MessageComposer
              message={editDraft}
              label="Edit first comment text"
              placeholder="Edit the public first note"
              sendLabel="Save edit"
              inputRef={savedCommentInput}
              disabled={Boolean(busy)}
              sendDisabled={!!review}
              maxLength={2000}
              onChange={setEditDraft}
              actions={[
                {
                  id: "cancel-edit",
                  label: "Cancel edit",
                  icon: <X className="size-4" />,
                  onClick: endEdit,
                },
              ]}
              onSubmit={(event) => {
                event.preventDefault();
                void saveEdit().catch(() => {});
              }}
            />
          )}
          {error && !confirmDelete && (
            <p role="alert" className="px-3 pb-2 text-sm text-destructive">
              {error.message}
            </p>
          )}
          <ConfirmationDialog
            open={confirmDelete && !review}
            zIndex={SHEET_Z_INDEX + 3}
            title={`${removeLabel}?`}
            description={
              surface
                ? "Remove this object from the project scene?"
                : "Delete this thread and its pending proposal? Saved scene changes are kept."
            }
            confirmLabel={removeLabel}
            confirmVariant="destructive-outline"
            onOpenChange={setConfirmDelete}
            onConfirm={() => void remove().catch(() => {})}
            pending={Boolean(busy)}
            returnFocusRef={moreButton}
            error={confirmDelete ? error?.message : undefined}
          />
        </section>,
        document.body,
      )}
    </>
  );
}
