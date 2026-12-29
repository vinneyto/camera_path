export function formatCommentTime(seconds: number) {
  const rounded = Math.round(seconds * 1000) / 1000;
  const minutes = Math.floor(rounded / 60);
  const remainder = rounded - 60 * minutes;
  const [whole, fraction] = remainder.toFixed(3).split(".");
  return `${minutes}:${whole.padStart(2, "0")}.${fraction.replace(/0+$/, "") || "0"}`;
}
