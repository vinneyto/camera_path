"use client";

import type { SceneTextLabel as SavedLabel } from "@camera-path/types/api";
import { Html } from "@react-three/drei";
import { useTimelineBadge } from "@camera-path/scene-runtime/viewport/timeline-visibility-group";
import { SCENE_BADGE_CLASS } from "./scene-badge-class";
import { SceneLabelMarkdown } from "./scene-label-markdown";

// Do not obscure the existing measurement badges or the interactive markers.
const LABEL_Z_INDEX_RANGE: [number, number] = [899, 800];
const SCENE_EVENTS = [
  "wheel",
  "pointerdown",
  "pointerup",
  "pointermove",
  "pointercancel",
  "touchstart",
  "touchmove",
  "touchend",
  "touchcancel",
  "click",
  "dblclick",
  "contextmenu",
];

export function SceneTextLabel({ label }: { label: SavedLabel }) {
  const badgeRef = useTimelineBadge();
  const singleLine = label.line_mode === "single-line";
  const maxHeight = singleLine ? undefined : (label.max_height_px ?? undefined);
  const scroll = maxHeight !== undefined;
  function isolateScrollInput(element: HTMLDivElement | null) {
    badgeRef?.(element);
    if (!scroll || !element) return;
    // Drei portals into the viewport. Stop native bubbling before scene
    // controls receive it, but don't cancel the browser's wheel/touch scroll.
    const isolate = (event: Event) => {
      // Height-capped labels can still fit. Give Camera View the wheel only
      // when there is no scroll range. Keep Orbit and touch isolation as-is.
      if (
        event.type === "wheel" &&
        element.scrollHeight <= element.clientHeight &&
        element.closest("[data-desktop-camera-wheel]")
      )
        return;
      event.stopPropagation();
    };
    for (const type of SCENE_EVENTS)
      element.addEventListener(type, isolate, { passive: true });
    return () => {
      for (const type of SCENE_EVENTS)
        element.removeEventListener(type, isolate);
    };
  }

  const text = singleLine
    ? label.text.replace(/[\r\n\u0085\u2028\u2029]+/g, " ")
    : label.text;
  return (
    <Html
      position={label.position}
      wrapperClass="pointer-events-none"
      zIndexRange={LABEL_Z_INDEX_RANGE}
    >
      <div
        ref={isolateScrollInput}
        data-scene-text-label={label.id}
        data-testid="scene-text-label"
        className={`absolute bottom-1.5 left-0 -translate-x-1/2 select-none border-sky-400 ${SCENE_BADGE_CLASS} ${
          singleLine
            ? "truncate"
            : `[overflow-wrap:anywhere] ${
                label.format === "plain"
                  ? "whitespace-pre-wrap"
                  : "[&_p]:whitespace-pre-wrap [&_li]:whitespace-pre-wrap [&_pre]:whitespace-pre-wrap [&_ol]:list-decimal [&_ul]:list-disc [&_ol]:pl-4 [&_ul]:pl-4 [&_p+p]:mt-1 [&_p+ul]:mt-1 [&_ul+p]:mt-1"
              }`
        } ${scroll ? "pointer-events-auto touch-pan-y overflow-x-hidden overflow-y-auto overscroll-contain" : "pointer-events-none"}`}
        style={{ width: label.width_px ?? "max-content", maxHeight }}
        role={scroll ? "group" : undefined}
        aria-label={scroll ? "Scrollable scene text label" : undefined}
        tabIndex={scroll ? 0 : undefined}
      >
        {label.format === "markdown" ? (
          <SceneLabelMarkdown text={label.text} singleLine={singleLine} />
        ) : (
          text
        )}
      </div>
    </Html>
  );
}
