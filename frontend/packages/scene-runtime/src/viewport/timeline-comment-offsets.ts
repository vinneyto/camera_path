"use client";

import { createContext, useContext } from "react";
import type { Vec3 } from "@camera-path/types/project";
import type { ViewportOffsets } from "./resolve-viewport-offsets";

export const TimelineCommentOffsetsContext = createContext<
  ViewportOffsets | undefined
>(undefined);

export function useTimelineCommentOffsets() {
  return useContext(TimelineCommentOffsetsContext);
}

export function mapTimelineCommentPoint(
  point: Vec3,
  offset?: Readonly<Vec3>,
): Vec3 {
  return offset
    ? [point[0] + offset[0], point[1] + offset[1], point[2] + offset[2]]
    : point;
}
