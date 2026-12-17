import { expect, it } from "vitest";
import { getAppAccentContrastColor } from "./get-app-accent-contrast-color";

it.each([
  ["#c57642", "#000000"],
  ["#6522ef", "#ffffff"],
  ["#ffffbb", "#000000"],
  ["#000000", "#ffffff"],
  ["#ffffff", "#000000"],
])("chooses a contrasting marker detail for %s", (accent, contrast) => {
  expect(getAppAccentContrastColor(accent)).toBe(contrast);
});
