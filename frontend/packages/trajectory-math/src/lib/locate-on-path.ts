import {
  Trajectory,
  type TrajectoryGeometry,
  type PathSample,
} from "./trajectory";
export type { PathSample } from "./trajectory";

const curves = new WeakMap<TrajectoryGeometry, Trajectory>();

/** Compatibility entry point; geometry is immutable for the lifetime of its compiled source. */
export function locateOnPath(
  geometry: TrajectoryGeometry,
  pathPosition: number,
): PathSample {
  let curve = curves.get(geometry);
  if (!curve) {
    curve = new Trajectory(geometry);
    curves.set(geometry, curve);
  }
  return curve.sampleProgress(pathPosition);
}
