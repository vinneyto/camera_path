import type { EditorSettingsUpdate } from "@camera-path/types/api";
import { ACCENT_COLOR_PATTERN } from "./editor-settings-key";

/** Use the same field whitelist for cached data, server responses and edits. */
export function validateEditorSettings(value: unknown): EditorSettingsUpdate {
  if (!value || typeof value !== "object") return {};
  const {
    webgpu_tile_renderer,
    show_grid,
    gaussian_dpr,
    accent_color,
    invert_touch_camera_scroll,
    invert_wheel_camera_scroll,
  } = value as Record<string, unknown>;
  return {
    ...(typeof webgpu_tile_renderer === "boolean"
      ? { webgpu_tile_renderer }
      : {}),
    ...(typeof invert_touch_camera_scroll === "boolean"
      ? { invert_touch_camera_scroll }
      : {}),
    ...(typeof invert_wheel_camera_scroll === "boolean"
      ? { invert_wheel_camera_scroll }
      : {}),
    ...(typeof show_grid === "boolean" ? { show_grid } : {}),
    ...(gaussian_dpr === "1x" || gaussian_dpr === "system"
      ? { gaussian_dpr }
      : {}),
    ...(typeof accent_color === "string" &&
    ACCENT_COLOR_PATTERN.test(accent_color)
      ? { accent_color: accent_color.toLowerCase() }
      : {}),
  };
}
