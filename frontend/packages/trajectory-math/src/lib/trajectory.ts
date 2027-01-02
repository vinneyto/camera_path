import { Vector3 } from "three";

import { evaluateBezier } from "@camera-path/trajectory-math/lib/evaluate-bezier";
import { evaluateBezierTangent } from "@camera-path/trajectory-math/lib/evaluate-bezier-tangent";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";

export interface PathSample {
  position: Vector3;
  tangent: Vector3;
}

export type TrajectoryGeometry = Pick<
  CompiledTrajectory,
  "position_segments" | "arc_length_table" | "total_length"
>;

/** Immutable authored geometry; each caller may supply its own reusable sample. */
export class Trajectory {
  constructor(readonly geometry: TrajectoryGeometry) {}

  get length() {
    return this.geometry.total_length;
  }

  sampleDistance(distance: number, out?: PathSample): PathSample {
    return this.sampleProgress(
      this.length > 0 ? distance / this.length : 0,
      out,
    );
  }

  sampleProgress(
    pathPosition: number,
    out: PathSample = {
      position: new Vector3(),
      tangent: new Vector3(),
    },
  ): PathSample {
    const segments = this.geometry.position_segments;
    if (segments.length === 0) {
      out.position.set(0, 0, 0);
      out.tangent.set(0, 0, -1);
      return out;
    }

    const table = this.geometry.arc_length_table;
    if (table.length === 0) {
      out.position.set(0, 0, 0);
      out.tangent.set(0, 0, -1);
      return out;
    }

    const targetDistance =
      Math.min(1, Math.max(0, pathPosition)) * this.geometry.total_length;
    let low = 0;
    let high = table.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (table[middle].distance <= targetDistance) low = middle + 1;
      else high = middle;
    }

    const rightIndex = Math.min(table.length - 1, low);
    const leftIndex = Math.max(0, rightIndex - 1);
    const left = table[leftIndex];
    const right = table[rightIndex];
    const distanceWidth = right.distance - left.distance;
    const weight =
      distanceWidth > 0 ? (targetDistance - left.distance) / distanceWidth : 0;
    const segmentIndex = right.segment_index;
    const leftT = left.segment_index === segmentIndex ? left.t : 0;
    const t = leftT + (right.t - leftT) * Math.min(1, Math.max(0, weight));
    const segment = segments[segmentIndex];

    evaluateBezier(segment, t, out.position);
    evaluateBezierTangent(segment, t, out.tangent);
    return out;
  }
}
