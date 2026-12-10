"use client";

import { useEditorActions } from "@camera-path/actions";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { useCameraState, useEditorTool } from "@camera-path/store";
import { Button } from "@camera-path/ui-kit";
import { MapPin } from "lucide-react";
import { useEffect } from "react";

export function MobilePlacementControl() {
  const mobile = useMobileScene();
  const orbit = useCameraState().cameraMode === "orbit";
  const { canEdit } = useAuth();
  const { activeTool } = useEditorTool();
  const { setActiveTool, exitMobilePointMode } = useEditorActions();
  const placing = activeTool === "mobile-point";

  useEffect(() => {
    if (!mobile || (!canEdit && placing)) exitMobilePointMode();
  }, [canEdit, exitMobilePointMode, mobile, placing]);

  if (!mobile || !orbit || !canEdit || (activeTool !== null && !placing))
    return null;
  return (
    <Button
      type="button"
      variant={placing ? "default" : "outline"}
      className="h-11 shadow-sm"
      aria-pressed={placing}
      onClick={() => setActiveTool(placing ? null : "mobile-point")}
    >
      {!placing && <MapPin aria-hidden="true" className="size-4" />}
      {placing ? "Done" : "Place point"}
    </Button>
  );
}
