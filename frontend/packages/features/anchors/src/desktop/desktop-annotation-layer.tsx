"use client";

import { paintAnnotationStrokes } from "@camera-path/scene-runtime/viewport/paint-annotation-strokes";
import type { CapturedSceneFrame } from "@camera-path/scene-runtime/viewport/viewport-frame-capture";
import type { CommentStroke } from "@camera-path/types/api";
import { Button, FLOATING_PANEL_Z_INDEX } from "@camera-path/ui-kit";
import { X } from "lucide-react";
import {
  useLayoutEffect,
  useRef,
  type Dispatch,
  type PointerEvent,
  type SetStateAction,
} from "react";

interface DesktopAnnotationLayerProps {
  frame: CapturedSceneFrame;
  strokes: CommentStroke[];
  setStrokes: Dispatch<SetStateAction<CommentStroke[]>>;
  locked: boolean;
  onClose: () => void;
}

export function DesktopAnnotationLayer({
  frame,
  strokes,
  setStrokes,
  locked,
  onClose,
}: DesktopAnnotationLayerProps) {
  const backdrop = useRef<HTMLDivElement>(null);
  const marks = useRef<HTMLCanvasElement>(null);
  const pointer = useRef<number | null>(null);
  useLayoutEffect(() => {
    const host = backdrop.current;
    host?.appendChild(frame.pixels);
    return () => frame.pixels.remove();
  }, [frame]);
  useLayoutEffect(() => {
    const context = marks.current?.getContext("2d");
    if (!context) return;
    context.clearRect(0, 0, context.canvas.width, context.canvas.height);
    paintAnnotationStrokes(context, frame.css_width, frame.css_height, strokes);
  }, [frame, strokes]);

  function location(event: PointerEvent<HTMLCanvasElement>): [number, number] {
    const rect = event.currentTarget.getBoundingClientRect();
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
      !event.isPrimary ||
      event.button !== 0 ||
      pointer.current !== null ||
      strokes.length >= 128 ||
      strokes.reduce((n, stroke) => n + stroke.points.length, 0) >= 8192
    )
      return;
    pointer.current = event.pointerId;
    event.currentTarget.setPointerCapture(event.pointerId);
    const point = location(event);
    setStrokes((previous) => [
      ...previous,
      { color: "#ff3e86", width_css_px: 4, points: [point] },
    ]);
  }

  function move(event: PointerEvent<HTMLCanvasElement>) {
    event.stopPropagation();
    if (locked || pointer.current !== event.pointerId) return;
    const point = location(event);
    setStrokes((previous) => {
      const stroke = previous.at(-1);
      const last = stroke?.points.at(-1);
      if (
        !stroke ||
        !last ||
        (last[0] === point[0] && last[1] === point[1]) ||
        stroke.points.length >= 2048 ||
        previous.reduce((n, entry) => n + entry.points.length, 0) >= 8192
      )
        return previous;
      return [
        ...previous.slice(0, -1),
        { ...stroke, points: [...stroke.points, point] },
      ];
    });
  }

  function finish(event: PointerEvent<HTMLCanvasElement>) {
    if (event.type === "pointerup") move(event);
    event.stopPropagation();
    if (pointer.current === event.pointerId) pointer.current = null;
  }

  return (
    <div
      data-scene-annotation
      className="absolute inset-0 select-none overflow-hidden"
      style={{ zIndex: FLOATING_PANEL_Z_INDEX - 1 }}
    >
      <div
        ref={backdrop}
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-background [&>canvas]:size-full"
      />
      <canvas
        ref={marks}
        aria-label="Annotation canvas"
        className="absolute inset-0 size-full cursor-crosshair touch-none"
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
      <div className="pointer-events-none absolute inset-0 border-2 border-[#ff3e86]" />
      <div className="absolute right-3 top-3 flex items-center gap-2 rounded-lg border bg-background px-2 py-1 shadow">
        <p className="text-xs">
          {locked ? "Annotation ready" : "Draw on the scene"}
        </p>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label="Close annotation"
          onClick={onClose}
        >
          <X aria-hidden="true" className="size-4" />
        </Button>
      </div>
    </div>
  );
}
