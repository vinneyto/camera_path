import { API_URL } from "@camera-path/api/config";
import { getGetProjectTimelineCapabilityUrl } from "@camera-path/api/client/generated/client";

/** A 404 is the known predecessor. Outages and unexpected contracts are not capability evidence. */
export async function readProjectTimelineCapability(
  signal?: AbortSignal,
): Promise<boolean> {
  const response = await fetch(
    `${API_URL}${getGetProjectTimelineCapabilityUrl()}`,
    {
      cache: "no-store",
      signal,
    },
  );
  if (response.status === 404) return false;
  if (
    response.status !== 200 ||
    (await response.json().catch(() => null))?.version !== 1
  )
    throw new Error("Could not verify seconds timeline support on this API.");
  return true;
}
