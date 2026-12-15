"use client";
import { useCommentPlacementShortcut } from "../model/use-comment-placement-shortcut";
import { useThree } from "@react-three/fiber";

export function AnchorToolShortcut() {
  useCommentPlacementShortcut(useThree((state) => state.gl.domElement));
  return null;
}
