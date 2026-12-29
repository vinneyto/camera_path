import type { ProjectTimelineCapability } from "@camera-path/types/api";
import { API_URL } from "@camera-path/api/config";
import { getGetProjectTimelineCapabilityUrl } from "@camera-path/api/client/generated/client";

/** A 404 is the known predecessor. Outages and unexpected contracts are not capability evidence. */
export async function readProjectTimelineCapability(
  signal?: AbortSignal,
  required?: Exclude<keyof ProjectTimelineCapability, "version">,
): Promise<boolean> {
  const response = await fetch(
    `${API_URL}${getGetProjectTimelineCapabilityUrl()}`,
    {
      cache: "no-store",
      signal,
    },
  );
  if (response.status === 404) return false;
  const capability = await response.json().catch(() => null);
  if (response.status !== 200 || capability?.version !== 1)
    throw new Error("Could not verify seconds timeline support on this API.");
  return required === undefined || capability[required] === true;
}
