"use client";

import { useProjectId } from "@camera-path/store";
import { useListDistanceMeasurements } from "../client/generated/client";

export function useDistanceMeasurements() {
  return useListDistanceMeasurements(useProjectId());
}
