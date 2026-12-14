import { useTexture } from "@react-three/drei";
import { DoubleSide } from "three";

import type { Vec3 } from "@camera-path/types/project";
import { getSurfaceTargetQuaternion } from "./get-surface-target-quaternion";

export function SurfaceTargetRing({
  position,
  normal,
  highlighted = false,
}: {
  position: Vec3;
  normal?: Vec3;
  highlighted?: boolean;
}) {
  const texture = useTexture("/anchor-target.png");
  return (
    <mesh
      position={position}
      raycast={() => undefined}
      quaternion={getSurfaceTargetQuaternion(normal)}
    >
      <planeGeometry args={[0.12, 0.12]} />
      <meshBasicMaterial
        depthWrite={false}
        map={texture}
        opacity={highlighted ? 0.65 : 0.45}
        polygonOffset
        polygonOffsetFactor={-1}
        side={DoubleSide}
        transparent
      />
    </mesh>
  );
}
