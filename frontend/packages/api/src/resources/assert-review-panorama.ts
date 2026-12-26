import { validateReviewPanorama } from "./validate-review-panorama";

// Signed editor URLs use their existing validation path.
export async function assertReviewPanorama(url: string, signal: AbortSignal) {
  const response = await fetch(url, { signal, cache: "no-store" });
  if (!response.ok) throw new Error("The exact panorama file is unavailable.");
  await validateReviewPanorama(await response.arrayBuffer(), signal);
}
