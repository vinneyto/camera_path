import {
  ACCENT_COLOR_KEY,
  ACCENT_COLOR_PATTERN,
} from "@camera-path/actions/user-settings/editor-settings-key";
import { getAppAccentContrastColor } from "./get-app-accent-contrast-color";

// Static source only. The cached string enters the CSSOM only after validation.
export const accentBootScript = `(() => {
  try {
    const accent = localStorage.getItem(${JSON.stringify(ACCENT_COLOR_KEY)});
    if (!accent || !${ACCENT_COLOR_PATTERN}.test(accent)) return;
    const style = document.documentElement.style;
    style.setProperty('--app-accent', accent);
    style.setProperty('--app-accent-contrast', (${getAppAccentContrastColor.toString()})(accent));
  } catch { /* CSS provides the default orange and its contrast. */ }
})();`;
