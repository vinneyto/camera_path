"use client";

import { useUserSettingsActions } from "@camera-path/actions";
import { useUserSettings } from "@camera-path/store";
import { Checkbox } from "@camera-path/ui-kit";

export function TouchCameraScrollSettings() {
  const { invertTouchCameraScroll } = useUserSettings();
  const { save } = useUserSettingsActions();
  return (
    <label className="flex items-center gap-2 text-xs">
      <Checkbox
        checked={invertTouchCameraScroll}
        onChange={(event) =>
          void save({ invert_touch_camera_scroll: event.target.checked })
        }
      />
      Invert touch scrolling in Camera View
    </label>
  );
}
