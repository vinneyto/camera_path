export function formatCommentTime(seconds: number) {
  const milliseconds = Math.round(seconds * 1000);
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 0)
    return `${seconds} s`;
  const minutes = Math.floor(milliseconds / 60_000);
  const whole = Math.floor((milliseconds % 60_000) / 1000);
  const fraction = String(milliseconds % 1000)
    .padStart(3, "0")
    .replace(/0+$/, "");
  return `${minutes}:${String(whole).padStart(2, "0")}.${fraction || "0"}`;
}
