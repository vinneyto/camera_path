"use client";

import type { Vec3 } from "@camera-path/types/project";
import { Html } from "@react-three/drei";
import { useTimelineBadge } from "@camera-path/scene-runtime/viewport/timeline-visibility-group";
import { SCENE_BADGE_CLASS } from "./scene-badge-class";

// Keep read-only measurements below interactive scene markers and controls.
const MEASUREMENT_LABEL_Z_INDEX_RANGE: [number, number] = [999, 900];

interface MeasurementLabelProps {
  anchor: Vec3;
  value: number;
  unit: "m" | "m²";
  tint: string;
  placement?: "above" | "center";
}

export function MeasurementLabel({
  anchor,
  value,
  unit,
  tint,
  placement = "above",
}: MeasurementLabelProps) {
  const badgeRef = useTimelineBadge();
  // Hide floating-point noise from the server's triangle area sum in the label
  // only. Keep the saved scalar and distance label formatting unchanged.
  const displayValue = unit === "m²" ? Number(value.toPrecision(15)) : value;
  return (
    <Html
      position={anchor}
      wrapperClass="pointer-events-none"
      zIndexRange={MEASUREMENT_LABEL_Z_INDEX_RANGE}
    >
      <span
        ref={badgeRef}
        data-measurement-label
        className={`pointer-events-none absolute left-0 -translate-x-1/2 select-none whitespace-nowrap ${SCENE_BADGE_CLASS} tabular-nums ${placement === "center" ? "top-0 -translate-y-1/2" : "bottom-1.5"}`}
        style={{ borderColor: tint }}
      >
        {`${displayValue} ${unit}`}
      </span>
    </Html>
  );
}
