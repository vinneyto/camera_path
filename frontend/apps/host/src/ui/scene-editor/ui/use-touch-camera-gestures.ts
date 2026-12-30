"use client";

import { useRef, type PointerEvent } from "react";

const TAP_TRAVEL = 8;
const TAP_DURATION = 250;
const DOUBLE_TAP_INTERVAL = 320;
const DOUBLE_TAP_DISTANCE = 32;
const RADIANS_PER_PIXEL = 0.004;

export function useTouchCameraGestures({
  eligible,
  looking,
  onTouchStart,
  onToggle,
  onLook,
}: {
  eligible: boolean;
  looking: boolean;
  onTouchStart: () => void;
  onToggle: () => void;
  onLook: (yaw: number, pitch: number) => void;
}) {
  const pointer = useRef<{
    id: number;
    startX: number;
    startY: number;
    x: number;
    y: number;
    time: number;
    moved: boolean;
  } | null>(null);
  const tap = useRef<{ x: number; y: number; time: number } | null>(null);

  function cancel() {
    pointer.current = null;
    tap.current = null;
  }

  return {
    cancel,
    onPointerDownCapture(event: PointerEvent<HTMLDivElement>) {
      if (event.pointerType !== "touch") return;
      if (
        !eligible ||
        !event.isPrimary ||
        !(event.target instanceof HTMLCanvasElement)
      ) {
        cancel();
        return;
      }
      pointer.current = {
        id: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        x: event.clientX,
        y: event.clientY,
        time: event.timeStamp,
        moved: false,
      };
      onTouchStart();
    },
    onPointerMoveCapture(event: PointerEvent<HTMLDivElement>) {
      const active = pointer.current;
      if (!eligible || !active || active.id !== event.pointerId) return;
      const { clientX: x, clientY: y } = event;
      if (!active.moved) {
        if (Math.hypot(x - active.startX, y - active.startY) <= TAP_TRAVEL)
          return;
        active.moved = true;
        tap.current = null;
      }
      if (looking) {
        onLook(
          (x - active.x) * -RADIANS_PER_PIXEL,
          (y - active.y) * -RADIANS_PER_PIXEL,
        );
      }
      active.x = x;
      active.y = y;
    },
    onPointerUpCapture(event: PointerEvent<HTMLDivElement>) {
      const active = pointer.current;
      if (!active || active.id !== event.pointerId) return;
      pointer.current = null;
      const { clientX: x, clientY: y, timeStamp: time } = event;
      if (!eligible || active.moved || time - active.time > TAP_DURATION) {
        tap.current = null;
        return;
      }
      const previous = tap.current;
      if (
        previous &&
        time - previous.time <= DOUBLE_TAP_INTERVAL &&
        Math.hypot(x - previous.x, y - previous.y) <= DOUBLE_TAP_DISTANCE
      ) {
        event.preventDefault();
        tap.current = null;
        onToggle();
      } else {
        tap.current = { x, y, time };
      }
    },
    onPointerCancelCapture: cancel,
  };
}
