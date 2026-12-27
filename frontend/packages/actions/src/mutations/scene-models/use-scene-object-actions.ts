"use client";
import { useProjectId } from "@camera-path/store";
import { useQueryClient } from "@tanstack/react-query";
import { useSceneWriteMutation } from "../../use-scene-write-mutation";

import {
  createSceneObject,
  deleteSceneObject,
  getGetProjectQueryKey,
  getCreateSceneObjectUrl,
  getListSceneObjectsQueryKey,
  getUpdateSceneObjectUrl,
  listSceneObjects,
  updateSceneObject,
  type updateSceneObjectResponse,
} from "@camera-path/api/client/generated/client";
import {
  getLatestObservedProjectRevision,
  orvalFetch,
  orvalFetchWithReviewedRevision,
} from "@camera-path/api/client/orval-fetch";
import { serializeSceneObjectUpdate } from "@camera-path/api/resources/serialize-scene-object-update";
import type {
  SceneObject,
  SceneObjectCreate,
  SceneObjectUpdate,
} from "@camera-path/types/api";
import type { SceneObjectTransform } from "@camera-path/types/scene-object-transform";
import { useEditorActions } from "../../actions-provider";
import { matchesSceneObjectTransform } from "./matches-scene-object-transform";

export interface SceneObjectReview {
  revision: number;
  expected: SceneObjectTransform;
  assetFileId?: string;
  assertCurrent(): void;
}

type Action =
  | {
      type: "add";
      assetId: string;
      position?: [number, number, number];
      review?: SceneObjectReview;
    }
  | { type: "add-light"; light: NonNullable<SceneObjectCreate["light"]> }
  | { type: "add-skybox"; assetId: string }
  | { type: "remove"; cloudId: string }
  | {
      type: "update";
      cloudId: string;
      changes: SceneObjectUpdate;
      review?: SceneObjectReview;
      affineBasisRevision?: number;
    };

export function useSceneObjectActions(explicitProjectId?: string) {
  const projectId = useProjectId(explicitProjectId);
  const queryClient = useQueryClient();
  const actions = useEditorActions();
  return useSceneWriteMutation({
    onMutate: (action: Action) =>
      action.type === "add-light"
        ? actions.captureDeferredObjectSelection()
        : undefined,
    mutationFn: async (action: Action) => {
      if (
        (action.type === "add" || action.type === "update") &&
        action.review
      ) {
        const { review } = action;
        review.assertCurrent();
        if (getLatestObservedProjectRevision(projectId) !== review.revision)
          throw new Error(
            "Project revision changed; start a new scene preview.",
          );
        const add = action.type === "add";
        const result = await orvalFetchWithReviewedRevision<{
          status: 201 | 200;
          headers: Headers;
          data: SceneObject;
        }>(
          add
            ? getCreateSceneObjectUrl(projectId)
            : getUpdateSceneObjectUrl(projectId, action.cloudId),
          {
            method: add ? "POST" : "PATCH",
            headers: { "If-Match": `"${review.revision}"` },
            body: add
              ? JSON.stringify({
                  library_asset_id: action.assetId,
                  library_asset_file_id: review.assetFileId,
                  // Library defaults and selected files can change independently
                  // of the reviewed project revision. Write the reviewed pose.
                  ...review.expected,
                } satisfies SceneObjectCreate)
              : serializeSceneObjectUpdate(action.changes),
          },
        );
        try {
          const readback = await listSceneObjects(projectId, {
            signal: AbortSignal.timeout(8000),
          });
          const revisionOf = (headers: Headers) =>
            Number(/^"(\d+)"$/.exec(headers.get("ETag") ?? "")?.[1]);
          const saved =
            readback.status === 200 &&
            readback.data.find((item) => item.id === result.data.id);
          if (
            result.status !== (add ? 201 : 200) ||
            result.data.project_id !== projectId ||
            !saved ||
            saved.project_id !== projectId ||
            saved.parent_id !== result.data.parent_id ||
            (add
              ? saved.library_asset_id !== action.assetId ||
                result.data.library_asset_id !== action.assetId ||
                saved.library_asset_file_id !== review.assetFileId ||
                result.data.library_asset_file_id !== review.assetFileId
              : saved.id !== action.cloudId) ||
            !(revisionOf(result.headers) > review.revision) ||
            !(revisionOf(readback.headers) >= revisionOf(result.headers)) ||
            revisionOf(readback.headers) <
              getLatestObservedProjectRevision(projectId) ||
            !matchesSceneObjectTransform(result.data, review.expected) ||
            !matchesSceneObjectTransform(saved, review.expected)
          )
            throw new Error(
              "Readback does not match the reviewed placement and transform.",
            );
          return { ...result, data: saved };
        } catch (cause) {
          throw new Error(
            "The scene write was accepted, but its result could not be verified. Inspect the live scene before retrying.",
            { cause },
          );
        }
      }
      if (action.type === "add")
        return createSceneObject(projectId, {
          library_asset_id: action.assetId,
          ...(action.position === undefined
            ? {}
            : { position: action.position }),
        });
      if (action.type === "add-skybox")
        return createSceneObject(projectId, {
          library_asset_id: action.assetId,
          skybox: true,
        });
      if (action.type === "remove")
        return deleteSceneObject(projectId, action.cloudId);
      if (action.type === "add-light")
        return createSceneObject(projectId, { light: action.light });
      if (action.changes.local_matrix) {
        const url = getUpdateSceneObjectUrl(projectId, action.cloudId);
        const body = serializeSceneObjectUpdate(action.changes);
        if (action.affineBasisRevision === undefined)
          return orvalFetch<updateSceneObjectResponse>(url, {
            method: "PATCH",
            body,
          });
        if (
          action.affineBasisRevision < 0 ||
          getLatestObservedProjectRevision(projectId) !==
            action.affineBasisRevision
        )
          throw new Error(
            "Project revision changed; start a new transform from the saved scene.",
          );
        return orvalFetchWithReviewedRevision<updateSceneObjectResponse>(url, {
          method: "PATCH",
          body,
          headers: { "If-Match": `"${action.affineBasisRevision}"` },
        });
      }
      return updateSceneObject(projectId, action.cloudId, action.changes);
    },
    onSuccess: (result, action, selection) => {
      if (action.type === "remove")
        actions.clearRemovedSceneObjects([action.cloudId]);
      if (action.type === "add-light" && result.status === 201)
        selection?.trySelect(result.data.id);
    },
    onSettled: async (_data, _error, _action, selection) => {
      selection?.release();
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: getListSceneObjectsQueryKey(projectId),
        }),
        queryClient.invalidateQueries({
          queryKey: getGetProjectQueryKey(projectId),
        }),
      ]);
    },
  });
}
