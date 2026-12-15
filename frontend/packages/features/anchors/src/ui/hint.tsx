"use client";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useCameraState, useEditorTool } from "@camera-path/store";

import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { MousePointerClick } from "lucide-react";
export function AnchorHint() {
  const tool = useEditorTool().activeTool;
  const mode = useCameraState().cameraMode;
  const mobile = useMobileScene();
  const canEdit = useAuth().canEdit;
  if (
    mobile ||
    !canEdit ||
    mode !== "orbit" ||
    (tool !== "comment" && tool !== "anchor-height")
  )
    return null;
  return (
    <div className="pointer-events-none hidden items-center gap-1.5 rounded-md border bg-background/85 px-2 py-1 text-[10px] text-muted-foreground shadow-sm backdrop-blur md:flex">
      <MousePointerClick className="size-3" />
      {tool === "comment"
        ? "Click a model to place a comment"
        : "Drag up to raise a comment or down to return an anchor to its base; Esc cancels"}
    </div>
  );
}
