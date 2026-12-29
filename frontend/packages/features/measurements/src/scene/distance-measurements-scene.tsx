"use client";

import { TimelineVisibilityGroup } from "@camera-path/scene-runtime/viewport/timeline-visibility-group";
import { timelineTargetKey } from "@camera-path/types/timeline-target-key";

import { useDistanceMeasurements } from "@camera-path/api/resources";
import { DistanceSegment } from "./distance-segment";
import { MeasurementLabel } from "./measurement-label";

const DEFAULT_MEASUREMENT_TINT = "#38bdf8";

export function DistanceMeasurementsScene() {
  const { data } = useDistanceMeasurements();
  if (data?.status !== 200) return null;

  return data.data.map(({ id, start, end, midpoint, distance_m, tint }) => {
    const color = tint ?? DEFAULT_MEASUREMENT_TINT;
    return (
      <TimelineVisibilityGroup
        key={id}
        id={timelineTargetKey("distance_measurement", id)}
      >
        {(badgeRef) => (
          <>
            <DistanceSegment
              timelineTargetId={timelineTargetKey("distance_measurement", id)}
              start={start}
              end={end}
              tint={color}
            />
            <MeasurementLabel
              badgeRef={badgeRef}
              anchor={midpoint}
              value={distance_m}
              unit="m"
              tint={color}
            />
          </>
        )}
      </TimelineVisibilityGroup>
    );
  });
}
