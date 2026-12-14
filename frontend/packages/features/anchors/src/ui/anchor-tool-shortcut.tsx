"use client";
import { useAnchorToolShortcut } from "@camera-path/feature-anchors/model/use-anchor-tool-shortcut";
import { useThree } from "@react-three/fiber";

export function AnchorToolShortcut() {
  useAnchorToolShortcut(useThree((state) => state.gl.domElement));
  return null;
}
