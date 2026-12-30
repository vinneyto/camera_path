import type { EditorSettingsUpdate } from "@camera-path/types/api";
import { EDITOR_SETTINGS_KEY } from "./editor-settings-key";
import { validateEditorSettings } from "./validate-editor-settings";

export function readEditorSettings(): EditorSettingsUpdate {
  try {
    const {
      webgpu_tile_renderer,
      show_grid,
      gaussian_dpr,
      invert_touch_camera_scroll,
    } = validateEditorSettings(
      JSON.parse(localStorage.getItem(EDITOR_SETTINGS_KEY) ?? "null"),
    );
    return {
      webgpu_tile_renderer,
      show_grid,
      gaussian_dpr,
      invert_touch_camera_scroll,
    };
  } catch {
    return {};
  }
}
