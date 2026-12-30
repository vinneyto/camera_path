"use client";

import { useLayoutEffect, useRef } from "react";
import type { TouchEvent, UIEvent } from "react";

const PAN_TRAVEL = 4;
const MOMENTUM_IDLE_MS = 250;

export function useTouchCameraScroll({
  enabled,
  scope,
  inverted,
  target,
  getEpoch,
  write,
}: {
  enabled: boolean;
  scope: object;
  inverted: boolean;
  target: number;
  getEpoch: () => number;
  write: (top: number, epoch: number) => boolean;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const appliedScroll = useRef(0);
  const gesture = useRef<{
    id: number;
    x: number;
    y: number;
    epoch: number;
    panning: boolean;
    momentumUntil: number | null;
  } | null>(null);

  function retire() {
    gesture.current = null;
  }

  useLayoutEffect(() => {
    gesture.current = null;
  }, [enabled, scope, inverted]);

  useLayoutEffect(() => {
    const element = scroller.current;
    if (!enabled || !element) return;
    if (Math.abs(element.scrollTop - target) > 1) element.scrollTop = target;
    appliedScroll.current = element.scrollTop;
  }, [enabled, scope, inverted, target]);

  return {
    ref: scroller,
    retire,
    onTouchStartCapture(event: TouchEvent<HTMLDivElement>) {
      retire();
      if (
        !enabled ||
        event.touches.length !== 1 ||
        !(event.target instanceof HTMLCanvasElement)
      )
        return;
      const touch = event.touches[0];
      gesture.current = {
        id: touch.identifier,
        x: touch.clientX,
        y: touch.clientY,
        epoch: getEpoch(),
        panning: false,
        momentumUntil: null,
      };
    },
    onTouchMoveCapture(event: TouchEvent<HTMLDivElement>) {
      const contact = gesture.current;
      const touch = event.touches[0];
      if (!contact) return;
      if (event.touches.length !== 1 || touch?.identifier !== contact.id) {
        retire();
        return;
      }
      const dy = Math.abs(touch.clientY - contact.y);
      if (dy >= PAN_TRAVEL && dy >= Math.abs(touch.clientX - contact.x))
        contact.panning = true;
    },
    onTouchEndCapture() {
      const contact = gesture.current;
      if (contact?.panning)
        contact.momentumUntil = performance.now() + MOMENTUM_IDLE_MS;
      else retire();
    },
    onTouchCancelCapture: retire,
    onWheelCapture: retire,
    onKeyDownCapture: retire,
    onScrollEnd(event: UIEvent<HTMLDivElement>) {
      if (
        event.target === event.currentTarget &&
        gesture.current?.momentumUntil != null
      )
        retire();
    },
    onScroll(event: UIEvent<HTMLDivElement>) {
      if (event.target !== event.currentTarget || !enabled) return;
      const element = event.currentTarget;
      const top = element.scrollTop;
      if (appliedScroll.current === top) return;
      const contact = gesture.current;
      if (
        contact?.panning &&
        (contact.momentumUntil === null ||
          performance.now() <= contact.momentumUntil) &&
        write(top, contact.epoch)
      ) {
        appliedScroll.current = top;
        if (contact.momentumUntil !== null)
          contact.momentumUntil = performance.now() + MOMENTUM_IDLE_MS;
        return;
      }
      // A late scroll can update DOM position, but it doesn't own the camera.
      // Keep a pending tap/contact intact; only its own vertical move can pan.
      element.scrollTop = appliedScroll.current;
    },
  };
}
