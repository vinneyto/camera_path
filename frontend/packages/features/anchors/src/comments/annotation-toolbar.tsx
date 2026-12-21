"use client";

import { Button } from "@camera-path/ui-kit";
import { Redo2, Undo2, X } from "lucide-react";
import type { useCommentAnnotation } from "./use-comment-annotation";

export function AnnotationToolbar({
  annotation: { canUndo, canRedo, undo, redo },
  className,
  locked,
  touchInput,
  closeDisabled,
  onClose,
}: {
  annotation: ReturnType<typeof useCommentAnnotation>;
  className: string;
  locked: boolean;
  touchInput?: boolean;
  closeDisabled?: boolean;
  onClose: () => void;
}) {
  const buttonClassName = touchInput
    ? "size-10 rounded-full border border-border/50 bg-background/80 shadow"
    : undefined;
  return (
    <div
      role="group"
      aria-label="Screenshot controls"
      className={className}
      onPointerDown={touchInput ? (event) => event.preventDefault() : undefined}
    >
      {!touchInput && (
        <p className="text-xs">
          {locked ? "Screenshot ready" : "Draw if needed"}
        </p>
      )}
      <Button
        type="button"
        size="icon"
        variant="ghost"
        aria-label="Undo"
        className={buttonClassName}
        disabled={locked || !canUndo}
        onClick={undo}
      >
        <Undo2 aria-hidden="true" className="size-4" />
      </Button>
      <Button
        type="button"
        size="icon"
        variant="ghost"
        aria-label="Redo"
        className={buttonClassName}
        disabled={locked || !canRedo}
        onClick={redo}
      >
        <Redo2 aria-hidden="true" className="size-4" />
      </Button>
      <Button
        type="button"
        size="icon"
        variant="ghost"
        aria-label="Close annotation"
        className={buttonClassName}
        disabled={closeDisabled}
        onClick={onClose}
      >
        <X aria-hidden="true" className="size-4" />
      </Button>
    </div>
  );
}
