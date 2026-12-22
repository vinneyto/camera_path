"use client";

import { useProjectId } from "@camera-path/store";
import { useListAreaMeasurements } from "../client/generated/client";

export function useAreaMeasurements() {
  return useListAreaMeasurements(useProjectId());
}
