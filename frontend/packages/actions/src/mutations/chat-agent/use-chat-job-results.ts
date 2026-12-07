"use client";

import {
  getListLibraryAssetsQueryKey,
  getListSceneObjectsQueryKey,
} from "@camera-path/api/client/generated/client";
import { invalidateProjectResource } from "@camera-path/api/project/invalidate-project-resource";
import { useProjectId } from "@camera-path/store";
import type { Job, PassJob } from "@camera-path/types/api";
import { isPassJob } from "@camera-path/types/is-pass-job";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";

export function useChatJobResults(job: Job | PassJob | undefined) {
  const projectId = useProjectId();
  const client = useQueryClient();
  const assets = useRef<string | undefined>(undefined);
  const replacements = useRef<string | undefined>(undefined);

  const assetIds = job?.assets.map((asset) => asset.id).join(",");
  const replacedAnchors = isPassJob(job)
    ? job.definition.passes
        .filter(
          (pass) =>
            pass.type === "replace_anchor_with_asset" &&
            pass.input.project_id === projectId &&
            job.execution.passes[pass.id]?.status === "succeeded",
        )
        .map(({ id }) => id)
        .join(",")
    : undefined;

  useEffect(() => {
    if (assetIds && assets.current !== assetIds) {
      void client.invalidateQueries({
        queryKey: getListLibraryAssetsQueryKey(),
      });
    }
    assets.current = assetIds;
  }, [assetIds, client]);

  useEffect(() => {
    if (replacedAnchors && replacements.current !== replacedAnchors) {
      void invalidateProjectResource(client, projectId, "anchors");
      void client.invalidateQueries({
        queryKey: getListSceneObjectsQueryKey(projectId),
      });
    }
    replacements.current = replacedAnchors;
  }, [replacedAnchors, client, projectId]);
}
