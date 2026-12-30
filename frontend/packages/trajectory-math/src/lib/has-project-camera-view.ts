import type { CompiledTrajectory } from "@camera-path/types/trajectory";

export function hasProjectCameraView(
  trajectory:
    | Pick<CompiledTrajectory, "position_segments" | "timeline">
    | null
    | undefined,
): boolean {
  const orientation = trajectory?.timeline?.orientation;
  return Boolean(
    trajectory?.timeline?.camera_position ||
    trajectory?.timeline?.camera_orientation ||
    trajectory?.timeline?.camera_fov ||
    trajectory?.position_segments.length ||
    (orientation && orientation !== "legacy" && orientation.keys.length),
  );
}
