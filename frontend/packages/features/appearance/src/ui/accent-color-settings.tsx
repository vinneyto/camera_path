"use client";

import { useUserSettingsActions } from "@camera-path/actions";
import { useUserSettings } from "@camera-path/store";
import { Button } from "@camera-path/ui-kit";

export function AccentColorSettings() {
  const { accentColor } = useUserSettings();
  const { setAccentColor, resetAccentColor } = useUserSettingsActions();
  return (
    <div className="flex items-center gap-3 text-xs">
      <label className="flex flex-1 items-center gap-2">
        <input
          type="color"
          className="size-8 cursor-pointer rounded border border-input focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          value={accentColor}
          onChange={(event) => setAccentColor(event.target.value)}
        />
        Accent color
      </label>
      <Button variant="outline" size="sm" onClick={resetAccentColor}>
        Reset color
      </Button>
    </div>
  );
}
