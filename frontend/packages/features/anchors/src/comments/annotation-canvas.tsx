"use client";

import { paintAnnotationStrokes } from "@camera-path/scene-runtime/viewport/paint-annotation-strokes";
import type { CapturedSceneFrame } from "@camera-path/scene-runtime/viewport/viewport-frame-capture";
import { useLayoutEffect, useRef, type PointerEvent } from "react";

import { AnnotationMarkerOverlays } from "./annotation-marker-overlays";
import type { useCommentAnnotation } from "./use-comment-annotation";

export interface AnnotationCanvasProps {
  frame: CapturedSceneFrame;
  annotation: ReturnType<typeof useCommentAnnotation>;
  locked: boolean;
  touchInput?: boolean;
}

export function AnnotationCanvas({
  frame,
  annotation: {
    strokes,
    draft,
    canStartStroke,
    startStroke,
    extendStroke,
    finishStroke,
  },
  locked,
  touchInput,
}: AnnotationCanvasProps) {
  const backdrop = useRef<HTMLDivElement>(null);
  const marks = useRef<HTMLCanvasElement>(null);
  const pointer = useRef<{
    id: number;
    rect: DOMRect;
    x: number;
    y: number;
    time: number;
    width: number;
  } | null>(null);
  useLayoutEffect(() => {
    const host = backdrop.current;
    host?.appendChild(frame.pixels);
    return () => frame.pixels.remove();
  }, [frame]);
  useLayoutEffect(() => {
    const canvas = marks.current;
    if (!canvas) return;
    if (!draft && strokes.length === 0) {
      // Reset the bitmap when there's nothing to repaint. A clear-only frame
      // can retain stale pixels in an accelerated 2D context.
      canvas.width = frame.pixels.width;
      return;
    }
    const context = canvas.getContext("2d");
    if (!context) return;
    context.clearRect(0, 0, context.canvas.width, context.canvas.height);
    paintAnnotationStrokes(
      context,
      frame.css_width,
      frame.css_height,
      draft ? [...strokes, draft] : strokes,
    );
  }, [frame, strokes, draft]);

  function location(
    event: PointerEvent<HTMLCanvasElement>,
    rect: DOMRect,
  ): [number, number] {
    const unit = (value: number) =>
      Math.round(Math.max(0, Math.min(1, value)) * 1_000_000) / 1_000_000;
    return [
      unit((event.clientX - rect.x) / rect.width),
      unit((event.clientY - rect.y) / rect.height),
    ];
  }

  function start(event: PointerEvent<HTMLCanvasElement>) {
    event.stopPropagation();
    event.preventDefault();
    if (
      locked ||
      (touchInput &&
        event.pointerType !== "touch" &&
        event.pointerType !== "pen") ||
      !event.isPrimary ||
      event.button !== 0 ||
      pointer.current !== null ||
      !canStartStroke
    )
      return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const width =
      event.pointerType === "pen" && event.pressure > 0
        ? 0.25 + 0.75 * Math.sqrt(event.pressure)
        : 0.8;
    pointer.current = {
      id: event.pointerId,
      rect,
      x: event.clientX,
      y: event.clientY,
      time: event.timeStamp,
      width,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    startStroke(location(event, rect), width);
  }

  function move(event: PointerEvent<HTMLCanvasElement>) {
    event.stopPropagation();
    const active = pointer.current;
    if (locked || active?.id !== event.pointerId) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (
      touchInput &&
      (rect.x !== active.rect.x ||
        rect.y !== active.rect.y ||
        rect.width !== active.rect.width ||
        rect.height !== active.rect.height)
    ) {
      // Keep the marks made before a resize without joining them to a jump in
      // coordinates from the same finger. The next gesture uses the new fit.
      pointer.current = null;
      finishStroke();
      return;
    }
    const distance = Math.hypot(
      event.clientX - active.x,
      event.clientY - active.y,
    );
    if (!distance) return;
    const stylus = event.pointerType === "pen" && event.pressure > 0;
    const elapsed = Math.max(1, event.timeStamp - active.time);
    const target = stylus
      ? 0.25 + 0.75 * Math.sqrt(event.pressure)
      : 0.25 + 0.75 / (1 + distance / elapsed);
    const weight = 1 - Math.exp(-Math.max(distance, elapsed / 4) / 8);
    const width =
      Math.round((active.width + (target - active.width) * weight) * 1000) /
      1000;
    pointer.current = {
      ...active,
      x: event.clientX,
      y: event.clientY,
      time: event.timeStamp,
      width,
    };
    extendStroke(location(event, rect), width);
  }

  function finish(event: PointerEvent<HTMLCanvasElement>) {
    if (event.type === "pointerup") move(event);
    event.stopPropagation();
    if (pointer.current?.id === event.pointerId) {
      pointer.current = null;
      finishStroke();
    }
  }

  return (
    <>
      <div
        ref={backdrop}
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-background [&>canvas]:size-full"
      />
      <AnnotationMarkerOverlays overlays={frame.markerOverlays} />
      <canvas
        ref={marks}
        aria-label="Annotation canvas"
        className="absolute inset-0 size-full cursor-crosshair touch-none select-none"
        width={frame.pixels.width}
        height={frame.pixels.height}
        onPointerDown={start}
        onPointerMove={move}
        onPointerUp={finish}
        onPointerCancel={finish}
        onLostPointerCapture={finish}
        onClick={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
        onWheel={(event) => event.stopPropagation()}
        onContextMenu={(event) => {
          event.stopPropagation();
          event.preventDefault();
        }}
      />
    </>
  );
}
