"use client";

import type { CommentPin } from "@camera-path/types/api";
import type { DesktopCommentSelection } from "@camera-path/types/editor-state";

interface DesktopCommentThreadProps {
  selection: DesktopCommentSelection;
  pin: CommentPin | undefined;
  canEdit: boolean;
  onPinCreated: (id: string) => void;
}

export function DesktopCommentThread({ pin }: DesktopCommentThreadProps) {
  // The placement-only fallback shows the saved pin's existing text. Thread
  // history, permissions and first-message submission belong in this body.
  return pin ? (
    <p className="min-h-0 overflow-y-auto p-3 whitespace-pre-wrap wrap-anywhere text-sm">
      {pin.text}
    </p>
  ) : null;
}
