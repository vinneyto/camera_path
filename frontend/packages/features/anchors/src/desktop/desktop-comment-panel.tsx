"use client";

import { Button, FLOATING_PANEL_Z_INDEX } from "@camera-path/ui-kit";
import { Trash2, X } from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  type ReactNode,
} from "react";
import type { Vec3 } from "@camera-path/types/project";
import { useDesktopCommentPanelBounds } from "./use-desktop-comment-panel-bounds";

export interface DesktopCommentPanelProps {
  children: ReactNode;
  title: string;
  position?: Vec3;
  markerHalfExtent: number;
  returnFocusId?: string;
  onClose: () => void;
  onEscape?: () => void;
  onDelete?: () => void;
  deleting: boolean;
}

export function DesktopCommentPanel({
  children,
  title,
  position,
  markerHalfExtent,
  returnFocusId,
  onClose,
  onEscape,
  onDelete,
  deleting,
}: DesktopCommentPanelProps) {
  const panel = useRef<HTMLElement>(null);
  const titleId = useId();
  useDesktopCommentPanelBounds(panel, position, markerHalfExtent);
  function closePanel() {
    const doc = panel.current?.ownerDocument;
    if (returnFocusId && doc && panel.current?.contains(doc.activeElement)) {
      doc.getElementById(returnFocusId)?.focus({ preventScroll: true });
    }
    onClose();
  }
  const close = useEffectEvent(() => (onEscape ?? closePanel)());
  useEffect(() => {
    function keyDown(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.repeat && !event.defaultPrevented)
        close();
    }
    window.addEventListener("keydown", keyDown);
    return () => window.removeEventListener("keydown", keyDown);
  }, []);
  return (
    <aside
      ref={panel}
      aria-labelledby={titleId}
      className="absolute top-3 bottom-[calc(var(--project-timeline-inset,0px)+var(--spacing)*3)] left-3 flex w-[min(22rem,55%)] min-h-0 flex-col overflow-hidden rounded-xl border bg-background text-foreground shadow-xl"
      style={{ zIndex: FLOATING_PANEL_Z_INDEX }}
    >
      <header className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-1.5">
        <h2 id={titleId} className="text-sm font-semibold">
          {title}
        </h2>
        <div className="flex shrink-0 items-center gap-1">
          {onDelete && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Delete comment"
              className="text-destructive hover:text-destructive"
              disabled={deleting}
              onClick={onDelete}
            >
              <Trash2 aria-hidden="true" className="size-4" />
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Close comment"
            onClick={closePanel}
          >
            <X aria-hidden="true" className="size-4" />
          </Button>
        </div>
      </header>
      {children}
    </aside>
  );
}
