"use client";

import { useCameraState } from "@camera-path/store";
import { useMobilePoint } from "@camera-path/scene-runtime/viewport/mobile-point-provider";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { MobilePointSheet } from "./mobile-point-sheet";

export function MobilePointOverlay() {
  const state = useMobilePoint();
  const mobile = useMobileScene();
  const orbit = useCameraState().cameraMode === "orbit";
  const selection = state?.selection;
  if (!mobile || !orbit || !state) return null;
  if (!selection) {
    return state.placing ? (
      <p
        role="status"
        className="pointer-events-none absolute left-3 top-3 max-w-32 rounded-md bg-background/90 px-2 py-1 text-xs shadow-sm"
      >
        Long-press a surface
      </p>
    ) : null;
  }
  return (
    <MobilePointSheet
      key={selection.kind === "comment" ? selection.id : selection.modelId}
      selection={selection}
      onClose={() =>
        state.setSelection((current) =>
          current === selection ? null : current,
        )
      }
      onPosition={state.setSheetTop}
    />
  );
}
