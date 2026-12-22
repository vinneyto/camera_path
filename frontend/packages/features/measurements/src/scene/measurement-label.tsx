"use client";

import type { Vec3 } from "@camera-path/types/project";
import { Html } from "@react-three/drei";

// Keep read-only measurements below interactive scene markers and controls.
const MEASUREMENT_LABEL_Z_INDEX_RANGE: [number, number] = [999, 900];

interface MeasurementLabelProps {
  anchor: Vec3;
  value: number;
  unit: "m" | "m²";
  tint: string;
}

export function MeasurementLabel({
  anchor,
  value,
  unit,
  tint,
}: MeasurementLabelProps) {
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
        data-measurement-label
        className="pointer-events-none absolute bottom-1.5 left-0 -translate-x-1/2 select-none whitespace-nowrap rounded-md border bg-slate-950/95 px-2 py-1 text-xs leading-none font-semibold text-white tabular-nums shadow-sm"
        style={{ borderColor: tint }}
      >
        {`${displayValue} ${unit}`}
      </span>
    </Html>
  );
}
