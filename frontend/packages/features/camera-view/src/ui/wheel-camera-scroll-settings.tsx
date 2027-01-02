"use client";

import { useUserSettingsActions } from "@camera-path/actions";
import { useUserSettings } from "@camera-path/store";
import { Checkbox } from "@camera-path/ui-kit";

export function WheelCameraScrollSettings() {
  const { invertWheelCameraScroll } = useUserSettings();
  const { save } = useUserSettingsActions();
  return (
    <label className="flex items-center gap-2 text-xs">
      <Checkbox
        checked={invertWheelCameraScroll}
        onChange={(event) =>
          void save({ invert_wheel_camera_scroll: event.target.checked })
        }
      />
      Invert mouse wheel scrolling in Camera View
    </label>
  );
}
