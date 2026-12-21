"use client";

import { useProjectId } from "@camera-path/store";
import { useMutationState } from "@tanstack/react-query";
import type { SceneWriteAttempt } from "../../use-scene-write-mutation";
import {
  SCENE_MARKER_CONVERSION,
  type SceneMarkerConversion,
} from "./scene-marker-conversion";

export function usePendingCommentConversionPosition(pinId: string | undefined) {
  const projectId = useProjectId();
  const pending = useMutationState({
    filters: {
      mutationKey: [SCENE_MARKER_CONVERSION],
      status: "pending",
    },
    select: (mutation) => ({
      projectId: mutation.options.mutationKey?.[1],
      conversion: (
        mutation.state.variables as
          SceneWriteAttempt<SceneMarkerConversion> | undefined
      )?.input,
    }),
  });
  // Filter during render: changing the selected thread need not trigger a
  // mutation-cache notification, and must never reuse another pin's position.
  return pending.findLast(
    ({ projectId: id, conversion }) =>
      id === projectId &&
      pinId !== undefined &&
      conversion?.request.destination === "anchor" &&
      conversion.request.marker_id === pinId,
  )?.conversion?.sourcePosition;
}
