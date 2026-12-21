"use client";
import { useEditorActions } from "@camera-path/actions";
import { useCommentSceneReview } from "@camera-path/actions/use-comment-scene-review";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useDesktopCommentPanelSide, useProjectId } from "@camera-path/store";
import { useSceneReviewNotice } from "@camera-path/store/use-scene-review-notice";
import type {
  SceneReview,
  SceneReviewAfter,
} from "@camera-path/store/editor-store";
import {
  Button,
  ConfirmationDialog,
  CONTEXT_MENU_Z_INDEX,
  FLOATING_UI_Z_INDEX_MIN,
} from "@camera-path/ui-kit";
import { useEffect, useRef, useState } from "react";

export function SceneReviewControls({
  review,
}: {
  review: SceneReview | null;
}) {
  const {
    setSceneReviewSide,
    endSceneReview,
    dismissSceneReviewNotice,
    retrySceneReviewRefresh,
  } = useEditorActions();
  const projectId = useProjectId();
  const intent = review?.intent;
  const { confirm } = useCommentSceneReview();
  const { canEdit } = useAuth();
  const notice = useSceneReviewNotice();
  const [confirmation, setConfirmation] = useState<SceneReviewAfter>();
  const [checking, setChecking] = useState<SceneReviewAfter>();
  const applyButton = useRef<HTMLButtonElement>(null);
  const dock = useDesktopCommentPanelSide();
  const side =
    intent?.layout === "desktop" && dock === "right" ? "left-3" : "right-3";
  useEffect(() => {
    if (!intent) return;
    function onKeyDown(event: KeyboardEvent) {
      if (
        !intent ||
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        intent.signal.aborted
      )
        return;
      event.preventDefault();
      endSceneReview(intent);
    }
    // Let focused dialogs/lightboxes consume Escape first, but act before the
    // desktop thread's window-level close so the authored reply stays mounted.
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [intent, endSceneReview]);
  if (!canEdit || (!review && !notice)) return null;
  const pending =
    notice?.kind === "pending" || (!!checking && checking === review?.after);
  const canApply =
    !!review?.snapshot?.revision &&
    review.rendered &&
    !!review.after &&
    !pending;
  return (
    <div
      role="group"
      aria-label="Scene review"
      className={`absolute ${side} top-3 flex max-w-[calc(100%-1.5rem)] flex-wrap items-center gap-1 rounded-lg bg-background p-1`}
      style={{ zIndex: FLOATING_UI_Z_INDEX_MIN }}
    >
      {review && !review.snapshot && (
        <span role="status" className="px-2 text-xs">
          Preparing review…
        </span>
      )}
      {review?.snapshot && (
        <>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={pending}
            aria-pressed={!review.after}
            onClick={() => setSceneReviewSide(review.intent, "before")}
          >
            Before
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={pending}
            aria-pressed={!!review.after}
            onClick={() => setSceneReviewSide(review.intent, "after")}
          >
            After
          </Button>
          {review.snapshot.revision !== undefined && (
            <Button
              ref={applyButton}
              type="button"
              size="sm"
              disabled={!canApply}
              onClick={() => setConfirmation(review.after ?? undefined)}
            >
              Apply
            </Button>
          )}
          {review.after && !review.rendered && (
            <span role="status" className="px-2 text-xs">
              Waiting for After to render…
            </span>
          )}
        </>
      )}
      {review && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => endSceneReview(review.intent)}
        >
          Close review
        </Button>
      )}
      {notice && (
        <>
          <span
            role={
              notice.kind === "rejected" || notice.kind === "uncertain"
                ? "alert"
                : "status"
            }
            className="px-2 text-xs"
          >
            {notice.text}
          </span>
          {notice.kind === "uncertain" ? (
            <Button
              type="button"
              size="sm"
              onClick={() => void retrySceneReviewRefresh(projectId)}
            >
              Retry refresh
            </Button>
          ) : (
            notice.kind !== "pending" && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={dismissSceneReviewNotice}
              >
                Dismiss
              </Button>
            )
          )}
        </>
      )}
      <ConfirmationDialog
        open={!!confirmation && confirmation === review?.after && canApply}
        onOpenChange={(open) => {
          if (!open) setConfirmation(undefined);
        }}
        title="Apply reviewed scene proposal?"
        description="This saves the exact proposal you reviewed in After. The pin leaves the scene; its thread and files are kept."
        confirmLabel="Apply reviewed changes"
        returnFocusRef={applyButton}
        zIndex={CONTEXT_MENU_Z_INDEX + 8}
        onConfirm={() => {
          if (!confirmation || confirmation !== review?.after || !canApply)
            return;
          setChecking(confirmation);
          setConfirmation(undefined);
          void confirm(confirmation).finally(() =>
            setChecking((current) =>
              current === confirmation ? undefined : current,
            ),
          );
        }}
      />
    </div>
  );
}
