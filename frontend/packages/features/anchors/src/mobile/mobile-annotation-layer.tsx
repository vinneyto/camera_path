"use client";

import { Button, FLOATING_PANEL_Z_INDEX } from "@camera-path/ui-kit";
import { X } from "lucide-react";
import { useLayoutEffect, useRef, type RefObject } from "react";
import {
  AnnotationCanvas,
  type AnnotationCanvasProps,
} from "../comments/annotation-canvas";
import { getPointSheetViewport } from "./get-point-sheet-viewport";

export function MobileAnnotationLayer({
  sheet,
  onClose,
  sending,
  ...canvas
}: AnnotationCanvasProps & {
  sheet: RefObject<HTMLElement | null>;
  onClose: () => void;
  sending: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  const area = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const layer = host.current;
    const available = area.current;
    const composer = sheet.current;
    if (!layer || !available || !composer) return;
    const viewport = window.visualViewport;
    function measure() {
      if (!layer || !available || !composer) return;
      const rect = layer.getBoundingClientRect();
      const { left, top, width, dockBottom } = getPointSheetViewport();
      // Same settled dock as the composer. Never use its entrance transform or
      // the live camera projection to position the frozen frame.
      const bottom = Math.min(rect.bottom, dockBottom - composer.offsetHeight);
      available.style.inset = `${Math.max(0, top - rect.top)}px ${Math.max(0, rect.right - left - width)}px ${Math.max(0, rect.bottom - bottom)}px ${Math.max(0, left - rect.left)}px`;
    }
    const observer = new ResizeObserver(measure);
    observer.observe(layer);
    observer.observe(composer);
    viewport?.addEventListener("resize", measure);
    viewport?.addEventListener("scroll", measure);
    window.addEventListener("resize", measure);
    measure();
    return () => {
      observer.disconnect();
      viewport?.removeEventListener("resize", measure);
      viewport?.removeEventListener("scroll", measure);
      window.removeEventListener("resize", measure);
    };
  }, [sheet]);

  const aspect = canvas.frame.css_width / canvas.frame.css_height;
  return (
    <div
      ref={host}
      data-scene-annotation="mobile"
      className="absolute inset-0 overflow-hidden bg-background"
      style={{ zIndex: FLOATING_PANEL_Z_INDEX - 1 }}
    >
      <div
        ref={area}
        className="absolute grid place-items-center [container-type:size]"
      >
        {/* The frozen pixels, marks and pointer target share this single fitted rect. */}
        <div
          data-annotation-frame
          className="relative"
          style={{
            aspectRatio: aspect,
            width: `min(100cqw, ${100 * aspect}cqh)`,
          }}
        >
          <AnnotationCanvas {...canvas} touchInput />
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 shadow-[inset_0_0_12px_#ff3e8670]"
          />
        </div>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label="Close annotation"
          className="absolute top-2 right-2 size-10 rounded-full border border-border/50 bg-background/80 shadow"
          onPointerDown={(event) => event.preventDefault()}
          disabled={sending}
          onClick={onClose}
        >
          <X aria-hidden="true" className="size-4" />
        </Button>
      </div>
    </div>
  );
}
