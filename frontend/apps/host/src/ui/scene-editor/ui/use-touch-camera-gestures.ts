"use client";

import { useEffectEvent, useLayoutEffect, useRef, type RefObject } from "react";

const TAP_TRAVEL = 8;
const TAP_DURATION = 250;
const DOUBLE_TAP_INTERVAL = 320;
const DOUBLE_TAP_DISTANCE = 32;
const RADIANS_PER_PIXEL = 0.004;

export function useTouchCameraGestures({
  scroller,
  scope,
  eligible,
  looking,
  onContact,
  onTouchStart,
  onToggle,
  onLook,
}: {
  scroller: RefObject<HTMLDivElement | null>;
  scope: object;
  eligible: boolean;
  looking: boolean;
  onContact: () => void;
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

  useLayoutEffect(() => {
    pointer.current = null;
    tap.current = null;
  }, [eligible, looking, scope]);

  const begin = useEffectEvent((event: PointerEvent, soleContact: boolean) => {
    onContact();
    if (
      !eligible ||
      !soleContact ||
      !event.isPrimary ||
      !(event.target instanceof HTMLCanvasElement) ||
      !scroller.current?.contains(event.target)
    ) {
      pointer.current = null;
      tap.current = null;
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
  });

  const move = useEffectEvent((event: PointerEvent) => {
    const active = pointer.current;
    if (!eligible || !active || active.id !== event.pointerId) return;
    const { clientX: x, clientY: y } = event;
    if (!active.moved) {
      if (Math.hypot(x - active.startX, y - active.startY) <= TAP_TRAVEL)
        return;
      active.moved = true;
      tap.current = null;
    }
    if (looking)
      onLook(
        (x - active.x) * -RADIANS_PER_PIXEL,
        (y - active.y) * -RADIANS_PER_PIXEL,
      );
    active.x = x;
    active.y = y;
  });

  const finish = useEffectEvent((event: PointerEvent) => {
    const active = pointer.current;
    if (!active || active.id !== event.pointerId) return;
    pointer.current = null;
    const { clientX: x, clientY: y, timeStamp: time } = event;
    if (
      !eligible ||
      active.moved ||
      time - active.time > TAP_DURATION ||
      Math.hypot(x - active.startX, y - active.startY) > TAP_TRAVEL
    ) {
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
  });

  useLayoutEffect(() => {
    const doc = scroller.current?.ownerDocument;
    if (!doc || !eligible) return;
    // Toolbar, timeline and portalled controls are not scroller descendants.
    // Collect their contacts before any React handler or propagation stop.
    const contacts = new Set<number>();
    const down = (event: PointerEvent) => {
      const touch = event.pointerType === "touch";
      if (touch) contacts.add(event.pointerId);
      begin(event, touch && contacts.size === 1);
    };
    const up = (event: PointerEvent) => {
      if (contacts.delete(event.pointerId)) finish(event);
    };
    const lostCapture = (event: PointerEvent) => {
      if (pointer.current?.id !== event.pointerId) return;
      pointer.current = null;
      tap.current = null;
    };
    const cancel = (event: PointerEvent) => {
      contacts.delete(event.pointerId);
      lostCapture(event);
    };
    const pointerMove = (event: PointerEvent) => {
      if (contacts.has(event.pointerId)) move(event);
    };
    const blur = () => {
      contacts.clear();
      pointer.current = null;
      tap.current = null;
    };
    doc.addEventListener("pointerdown", down, true);
    doc.addEventListener("pointermove", pointerMove, true);
    doc.addEventListener("pointerup", up, true);
    doc.addEventListener("pointercancel", cancel, true);
    doc.addEventListener("lostpointercapture", lostCapture, true);
    doc.defaultView?.addEventListener("blur", blur);
    return () => {
      doc.removeEventListener("pointerdown", down, true);
      doc.removeEventListener("pointermove", pointerMove, true);
      doc.removeEventListener("pointerup", up, true);
      doc.removeEventListener("pointercancel", cancel, true);
      doc.removeEventListener("lostpointercapture", lostCapture, true);
      doc.defaultView?.removeEventListener("blur", blur);
    };
  }, [eligible, scroller]);
}
