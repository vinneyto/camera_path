"use client";

import { Button, FLOATING_PANEL_Z_INDEX, Tooltip } from "@camera-path/ui-kit";
import { PanelLeft, PanelRight, Trash2, X } from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  type ReactNode,
} from "react";
import type { DesktopCommentPanelSide } from "@camera-path/types/editor-state";
import { cn } from "@camera-path/ui-kit/lib/cn";
import { useEditorTool } from "@camera-path/store";
import type { Vec3 } from "@camera-path/types/project";
import { useDesktopCommentPanelBounds } from "./use-desktop-comment-panel-bounds";

export interface DesktopCommentPanelProps {
  children: ReactNode;
  title: string;
  side: DesktopCommentPanelSide;
  onToggleSide: () => void;
  dockLocked?: boolean;
  position?: Vec3;
  markerHalfExtent: number;
  returnFocusId?: string;
  onClose: () => void;
  closeLocked?: boolean;
  onEscape?: () => void;
  onDelete?: () => void;
  deleting: boolean;
}

export function DesktopCommentPanel({
  children,
  title,
  side,
  onToggleSide,
  dockLocked = false,
  position,
  markerHalfExtent,
  returnFocusId,
  onClose,
  closeLocked,
  onEscape,
  onDelete,
  deleting,
}: DesktopCommentPanelProps) {
  const panel = useRef<HTMLElement>(null);
  const { activeTool } = useEditorTool();
  const titleId = useId();
  const pointerActivated = useRef(false);
  useLayoutEffect(() => {
    const trigger = returnFocusId
      ? panel.current?.ownerDocument.getElementById(returnFocusId)
      : null;
    if (trigger?.dataset.commentActivation) {
      pointerActivated.current =
        trigger.dataset.commentActivation === "pointer";
      delete trigger.dataset.commentActivation;
    }
  }, [returnFocusId]);
  useDesktopCommentPanelBounds(panel, position, markerHalfExtent, side);
  const destination = side === "left" ? "right" : "left";
  const toggleLabel = `Move comment panel to ${destination}`;
  const dockLockReason = "Finish or cancel drawing before moving the panel";
  const DockIcon = side === "left" ? PanelRight : PanelLeft;
  function closePanel(keyboardClose = false) {
    if (closeLocked) return;
    const doc = panel.current?.ownerDocument;
    const trigger = returnFocusId ? doc?.getElementById(returnFocusId) : null;
    if (trigger && panel.current?.contains(doc?.activeElement ?? null)) {
      // Text inputs match :focus-visible even after a mouse click. Moving focus
      // from one back to a pointer-activated marker must not paint its hit box.
      // Keep DOM focus so Tab continues from the trigger, and keep the normal
      // focus indicator for keyboard activation.
      if (pointerActivated.current && !keyboardClose)
        trigger.dataset.pointerFocusReturn = "";
      trigger.focus({ preventScroll: true });
    }
    onClose();
  }
  const close = useEffectEvent((event: KeyboardEvent) => {
    // Let an active scene tool or gesture cancel before dismissing a thread.
    if (!onEscape && activeTool !== null) return;
    event.preventDefault();
    (onEscape ?? closePanel)();
  });
  useEffect(() => {
    function keyDown(event: KeyboardEvent) {
      if (
        event.key === "Escape" &&
        !event.repeat &&
        !event.isComposing &&
        !event.defaultPrevented
      )
        close(event);
    }
    window.addEventListener("keydown", keyDown);
    return () => window.removeEventListener("keydown", keyDown);
  }, []);
  return (
    <aside
      ref={panel}
      aria-labelledby={titleId}
      data-comment-panel-side={side}
      className={cn(
        "absolute top-3 bottom-[calc(var(--project-timeline-inset,0px)+var(--spacing)*3)] flex w-[min(22rem,55%)] min-h-0 flex-col overflow-hidden rounded-xl border bg-background text-foreground shadow-xl",
        side === "left" ? "left-3" : "right-3",
      )}
      style={{ zIndex: FLOATING_PANEL_Z_INDEX }}
    >
      <header className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-1">
          <h2 id={titleId} className="text-sm font-semibold">
            {title}
          </h2>
          <Tooltip label={dockLocked ? dockLockReason : toggleLabel}>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={toggleLabel}
              aria-disabled={dockLocked || undefined}
              aria-description={dockLocked ? dockLockReason : undefined}
              className={
                dockLocked ? "cursor-not-allowed opacity-50" : undefined
              }
              onClick={() => {
                if (!dockLocked) onToggleSide();
              }}
            >
              <DockIcon aria-hidden="true" className="size-4" />
            </Button>
          </Tooltip>
        </div>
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
            disabled={closeLocked}
            onClick={(event) => closePanel(event.detail === 0)}
          >
            <X aria-hidden="true" className="size-4" />
          </Button>
        </div>
      </header>
      {children}
    </aside>
  );
}
