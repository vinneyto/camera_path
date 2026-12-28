import { getGetProjectTimelineCapabilityUrl } from "@camera-path/api/client/generated/client";
import { API_URL } from "@camera-path/api/config";

export async function readVisibilityTrackCapability(signal?: AbortSignal) {
  const response = await fetch(
    `${API_URL}${getGetProjectTimelineCapabilityUrl()}`,
    { cache: "no-store", signal },
  );
  if (response.status === 404) return false;
  const capability = response.ok
    ? await response.json().catch(() => null)
    : null;
  return (
    response.status === 200 &&
    capability?.version === 1 &&
    capability?.visibility_tracks === true
  );
}
