"use client";

import { useAreaMeasurements } from "@camera-path/api/resources";
import { Fragment } from "react";
import { AreaSurface } from "./area-surface";
import { MeasurementLabel } from "./measurement-label";

const DEFAULT_AREA_TINT = "#38bdf8";

export function AreaMeasurementsScene() {
  const { data } = useAreaMeasurements();
  if (data?.status !== 200) return null;

  return data.data.map(({ id, vertices, triangles, anchor, area_m2, tint }) => {
    const color = tint ?? DEFAULT_AREA_TINT;
    return (
      <Fragment key={id}>
        <AreaSurface vertices={vertices} triangles={triangles} tint={color} />
        <MeasurementLabel
          anchor={anchor}
          value={area_m2}
          unit="m²"
          tint={color}
          placement="center"
        />
      </Fragment>
    );
  });
}
