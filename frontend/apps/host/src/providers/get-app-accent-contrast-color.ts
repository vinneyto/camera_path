/** Choose black or white by maximum contrast with the validated sRGB accent.
 * Keep self-contained: the root layout also embeds this in its first-paint script.
 */
export function getAppAccentContrastColor(
  accent: string,
): "#000000" | "#ffffff" {
  const channels = [1, 3, 5].map((offset) => {
    const s = parseInt(accent.slice(offset, offset + 2), 16) / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  const luminance =
    0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  return (luminance + 0.05) / 0.05 >= 1.05 / (luminance + 0.05)
    ? "#000000"
    : "#ffffff";
}
