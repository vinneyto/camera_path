import { mix, vec4 } from "three/tsl";
import type { PassNode } from "three/webgpu";
import { compositePremultipliedOver } from "./composite-premultiplied-over";

export function compositePreSplatAreas(
  opaque: PassNode,
  preSplat: PassNode,
  areas: PassNode,
) {
  const opaqueViewZ = opaque.getViewZNode();
  const preSplatViewZ = preSplat.getViewZNode();
  const areaViewZ = areas.getViewZNode();
  // Occlude each pass against opaque depth before either can blend over the
  // other. Use their nearest surviving depths to order the translucent colors.
  const preSplatColor = vec4(preSplat).mul(
    preSplatViewZ.greaterThanEqual(opaqueViewZ).select(1, 0),
  );
  const areaColor = vec4(areas).mul(
    areaViewZ.greaterThanEqual(opaqueViewZ).select(1, 0),
  );
  // Sample both colors outside nonuniform shader branches.
  const areaOnTop = areaViewZ.greaterThanEqual(preSplatViewZ).select(1, 0);
  const orderedDecorations = mix(
    compositePremultipliedOver(areaColor, preSplatColor),
    compositePremultipliedOver(preSplatColor, areaColor),
    areaOnTop,
  );
  return compositePremultipliedOver(opaque, orderedDecorations);
}
