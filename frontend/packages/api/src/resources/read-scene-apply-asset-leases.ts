import type { SceneObject } from "@camera-path/types/api";
import { getListSceneObjectsUrl } from "../client/generated/client";
import { API_URL } from "../config";

export async function readSceneApplyAssetLeases(
  projectId: string,
  signal: AbortSignal,
) {
  // An asset retry samples only the current handoff revision. An unexpected
  // response must not advance the global revision or trigger a transport retry.
  const response = await fetch(
    `${API_URL}${getListSceneObjectsUrl(projectId)}`,
    {
      method: "GET",
      cache: "no-store",
      signal,
    },
  );
  if (response.status !== 200)
    throw new Error("Could not refresh the saved scene assets.");
  return {
    status: 200 as const,
    headers: response.headers,
    data: (await response.json()) as SceneObject[],
  };
}
