"use client";

import { TimelineVisibilityGroup } from "@camera-path/scene-runtime/viewport/timeline-visibility-group";
import { timelineTargetKey } from "@camera-path/types/timeline-target-key";

import { useAreaMeasurements } from "@camera-path/api/resources";
import { AreaSurface } from "./area-surface";
import { MeasurementLabel } from "./measurement-label";

const DEFAULT_AREA_TINT = "#38bdf8";

export function AreaMeasurementsScene() {
  const { data } = useAreaMeasurements();
  if (data?.status !== 200) return null;

  return data.data.map(({ id, vertices, triangles, anchor, area_m2, tint }) => {
    const color = tint ?? DEFAULT_AREA_TINT;
    return (
      <TimelineVisibilityGroup
        key={id}
        id={timelineTargetKey("area_measurement", id)}
      >
        {(badgeRef) => (
          <>
            <AreaSurface
              timelineTargetId={timelineTargetKey("area_measurement", id)}
              vertices={vertices}
              triangles={triangles}
              tint={color}
            />
            <MeasurementLabel
              badgeRef={badgeRef}
              anchor={anchor}
              value={area_m2}
              unit="m²"
              tint={color}
              placement="center"
            />
          </>
        )}
      </TimelineVisibilityGroup>
    );
  });
}
