"use client";

import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useMobilePoint } from "@camera-path/scene-runtime/viewport/mobile-point-provider";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { useCameraState, useEditorTool } from "@camera-path/store";
import { Button } from "@camera-path/ui-kit";
import { MapPin } from "lucide-react";
import { useEffect } from "react";

export function MobilePlacementControl() {
  const state = useMobilePoint();
  const mobile = useMobileScene();
  const orbit = useCameraState().cameraMode === "orbit";
  const { canEdit } = useAuth();
  const { activeTool } = useEditorTool();
  const setPlacing = state?.setPlacing;
  const setSelection = state?.setSelection;
  const available = mobile && orbit && activeTool === null && canEdit;
  useEffect(() => {
    if (!available) setPlacing?.(false);
    if (!mobile || !orbit) setSelection?.(null);
    else if (!available) {
      setSelection?.((value) => (value?.kind === "surface" ? null : value));
    }
  }, [available, mobile, orbit, setPlacing, setSelection]);

  if (!available || !state) return null;
  return (
    <Button
      type="button"
      variant={state.placing ? "default" : "outline"}
      className="h-11 shadow-sm"
      aria-pressed={state.placing}
      onClick={() => {
        if (state.placing) state.setSelection(null);
        state.setPlacing(!state.placing);
      }}
    >
      {!state.placing && <MapPin aria-hidden="true" className="size-4" />}
      {state.placing ? "Done" : "Place point"}
    </Button>
  );
}
