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

// Pointer Events reports 0.5 for active pointers without pressure hardware.
const defaultContactPressure = 0.5;

function penWidth(pressure: number) {
  return Math.round((0.25 + 0.75 * Math.sqrt(pressure)) * 1000) / 1000;
}

function readPenPressure(event: PointerEvent<HTMLCanvasElement>) {
  const { pointerType, pressure } = event;
  return pointerType === "pen" && pressure >= 0 && pressure <= 1
    ? pressure
    : undefined;
}

export function AnnotationCanvas({
  frame,
  annotation: { strokes, draft, startStroke, extendStroke, finishStroke },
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
    hasPenPressure: boolean;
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
      pointer.current !== null
    )
      return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const { clientX, clientY } = event;
    // A move can arrive via capture even when the pen is off the canvas.
    if (
      event.type === "pointermove" &&
      (clientX < rect.left ||
        clientX >= rect.right ||
        clientY < rect.top ||
        clientY >= rect.bottom)
    )
      return;
    const pressure = readPenPressure(event);
    const hasPenPressure =
      pressure !== undefined && pressure !== defaultContactPressure;
    const width = hasPenPressure ? penWidth(pressure) : 0.8;
    if (!startStroke(location(event, rect), width)) return;
    pointer.current = {
      id: event.pointerId,
      rect,
      x: clientX,
      y: clientY,
      time: event.timeStamp,
      width,
      hasPenPressure,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function sample(event: PointerEvent<HTMLCanvasElement>, release = false) {
    event.stopPropagation();
    const active = pointer.current;
    if (active?.id !== event.pointerId) {
      // Recontact with the barrel held changes the tip button on a move.
      if (
        !active &&
        !release &&
        event.pointerType === "pen" &&
        event.button === 0 &&
        (event.buttons & 3) === 3
      )
        start(event);
      return;
    }
    if (!release && event.pointerType === "pen" && !(event.buttons & 1)) {
      // The tip can lift while another pen button remains pressed. Browsers
      // then send a move, not pointerup. Finish at the last contact sample.
      pointer.current = null;
      if (event.currentTarget.hasPointerCapture(event.pointerId))
        event.currentTarget.releasePointerCapture(event.pointerId);
      finishStroke();
      return;
    }
    if (locked) return;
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
    // A release can contribute a final position, but its zero pressure is
    // not a contact sample. Keep the last contact width for that segment.
    const pressure = release ? undefined : readPenPressure(event);
    const acquiredPressure =
      !active.hasPenPressure &&
      pressure !== undefined &&
      pressure !== defaultContactPressure;
    const hasPenPressure = active.hasPenPressure || acquiredPressure;
    const elapsed = Math.max(1, event.timeStamp - active.time);
    let width = active.width;
    if (hasPenPressure) {
      if (pressure !== undefined) width = penWidth(pressure);
    } else if (!release && distance) {
      const target = 0.25 + 0.75 / (1 + distance / elapsed);
      const weight = 1 - Math.exp(-Math.max(distance, elapsed / 4) / 8);
      width = Math.round((width + (target - width) * weight) * 1000) / 1000;
    }
    if (!distance && width === active.width && !acquiredPressure) return;
    pointer.current = {
      ...active,
      x: event.clientX,
      y: event.clientY,
      time: event.timeStamp,
      width,
      hasPenPressure,
    };
    extendStroke(location(event, rect), width, {
      penPressureSample: pressure !== undefined && hasPenPressure,
      // Earlier 0.5 samples were provisional; once the pen provides real
      // pressure, those samples belong to the same pressure-based stroke.
      pressurePrefixWidth: acquiredPressure
        ? penWidth(defaultContactPressure)
        : undefined,
    });
  }

  function finish(event: PointerEvent<HTMLCanvasElement>) {
    if (event.type === "pointerup") sample(event, true);
    event.stopPropagation();
    if (pointer.current?.id === event.pointerId) {
      // A loss from the previous contact can arrive after recapture.
      if (
        event.type === "lostpointercapture" &&
        event.currentTarget.hasPointerCapture(event.pointerId)
      )
        return;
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
        onPointerMove={(event) => sample(event)}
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
