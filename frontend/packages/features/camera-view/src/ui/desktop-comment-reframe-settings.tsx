"use client";

import { useUserSettingsActions } from "@camera-path/actions";
import { useUserSettings } from "@camera-path/store";
import { Checkbox } from "@camera-path/ui-kit";

export function DesktopCommentReframeSettings() {
  const { alwaysReframeDesktopComments } = useUserSettings();
  const { setAlwaysReframeDesktopComments } = useUserSettingsActions();
  return (
    <label className="flex items-center gap-2 text-xs">
      <Checkbox
        checked={alwaysReframeDesktopComments}
        onChange={(event) =>
          setAlwaysReframeDesktopComments(event.target.checked)
        }
      />
      Always reframe when opening a comment on desktop
    </label>
  );
}
