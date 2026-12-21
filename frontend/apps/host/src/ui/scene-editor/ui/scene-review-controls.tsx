"use client";
import { useEditorActions } from "@camera-path/actions";
import { useDesktopCommentPanelSide } from "@camera-path/store";
import type { SceneReview } from "@camera-path/store/editor-store";
import { Button, FLOATING_UI_Z_INDEX_MIN } from "@camera-path/ui-kit";
import { useEffect } from "react";

export function SceneReviewControls({ review }: { review: SceneReview }) {
  const { setSceneReviewSide, endSceneReview } = useEditorActions();
  const { intent } = review;
  const dock = useDesktopCommentPanelSide();
  const side =
    review.intent.layout === "desktop" && dock === "right"
      ? "left-3"
      : "right-3";
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (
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
  return (
    <div
      role="group"
      aria-label="Scene review"
      className={`absolute ${side} top-3 flex items-center gap-1 rounded-lg bg-background p-1`}
      style={{ zIndex: FLOATING_UI_Z_INDEX_MIN }}
    >
      {!review.snapshot && (
        <span role="status" className="px-2 text-xs">
          Preparing review…
        </span>
      )}
      {review.snapshot && (
        <>
          <Button
            type="button"
            size="sm"
            variant="outline"
            aria-pressed={!review.after}
            onClick={() => setSceneReviewSide(review.intent, "before")}
          >
            Before
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            aria-pressed={!!review.after}
            onClick={() => setSceneReviewSide(review.intent, "after")}
          >
            After
          </Button>
        </>
      )}
      <Button
        type="button"
        size="sm"
        variant="ghost"
        onClick={() => endSceneReview(review.intent)}
      >
        Close review
      </Button>
    </div>
  );
}
