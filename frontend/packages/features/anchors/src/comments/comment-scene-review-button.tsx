"use client";
import { useSceneReviewActive, useSceneReviewNotice } from "@camera-path/store";
import type { DesktopCommentSelection } from "@camera-path/types/editor-state";
import { useCommentSceneReview } from "@camera-path/actions/use-comment-scene-review";
import { Button } from "@camera-path/ui-kit";

export function CommentSceneReviewButton({
  selection,
  layout,
  disabled,
}: {
  selection: Extract<DesktopCommentSelection, { kind: "comment" }>;
  layout: "desktop" | "mobile";
  disabled: boolean;
}) {
  const active = useSceneReviewActive();
  const notice = useSceneReviewNotice();
  const { review } = useCommentSceneReview();
  return (
    <div className="shrink-0 px-3 py-1">
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={
          disabled ||
          active ||
          notice?.kind === "pending" ||
          notice?.kind === "uncertain"
        }
        onClick={() => void review(layout, selection)}
      >
        Review scene proposal
      </Button>
    </div>
  );
}
