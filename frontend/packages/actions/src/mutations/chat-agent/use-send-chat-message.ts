"use client";
import { useRef } from "react";
import { useProjectId } from "@camera-path/store";
import { trajectoryObjectId } from "@camera-path/types/trajectory-object-id";
import { useQueryClient } from "@tanstack/react-query";
import { useSceneWriteMutation } from "../../use-scene-write-mutation";
import { useEditorActions } from "../../actions-provider";

import { uploadChatImage } from "@camera-path/api/upload-chat-image";
import {
  getListSceneObjectsQueryKey,
  getListLibraryAssetsQueryKey,
  getListJobsQueryKey,
  getListProjectGenerationJobsQueryKey,
} from "@camera-path/api/client/generated/client";
import { projectApi } from "@camera-path/api/project";
import { invalidateProjectResource } from "@camera-path/api/project/invalidate-project-resource";

interface SendChatMessageVariables {
  id: string;
  message: string;
  onAccepted: () => void;
  files?: File[];
  selectedObjectId?: string | null;
  attachmentIds?: string[];
}

export function useSendChatMessage(explicitProjectId?: string) {
  const uploads = useRef(
    new WeakMap<
      File,
      { projectId: string; promise: ReturnType<typeof uploadChatImage> }
    >(),
  );
  const projectId = useProjectId(explicitProjectId);
  const queryClient = useQueryClient();
  const actions = useEditorActions();
  return useSceneWriteMutation({
    onMutate: ({ selectedObjectId }: SendChatMessageVariables) =>
      selectedObjectId ? undefined : actions.captureDeferredObjectSelection(),
    mutationFn: async (
      {
        id,
        message,
        onAccepted,
        files = [],
        selectedObjectId = null,
        attachmentIds = [],
      }: SendChatMessageVariables,
      _mutation,
      assertAllowed,
    ) => {
      const attachments = [];
      for (const file of files) {
        assertAllowed();
        let entry = uploads.current.get(file);
        if (!entry || entry.projectId !== projectId) {
          entry = {
            projectId,
            promise: uploadChatImage(projectId, file, assertAllowed).catch(
              (error) => {
                uploads.current.delete(file);
                throw error;
              },
            ),
          };
          uploads.current.set(file, entry);
        }
        attachments.push(await entry.promise);
      }
      const context = {
        selected_object_id: selectedObjectId,
        attachment_ids: [...attachmentIds, ...attachments.map((a) => a.id)],
      };
      assertAllowed();
      await projectApi.saveUserMessage(projectId, id, message, context);
      onAccepted();
      await invalidateProjectResource(queryClient, projectId, "chat");
      assertAllowed();
      return {
        response: await projectApi.chat(projectId, id, message, context),
        selectedObjectId,
      };
    },
    onSuccess: ({ response }, _variables, selection) => {
      if (response.compiled.position_segments.length)
        selection?.trySelect(trajectoryObjectId);
    },
    onSettled: (_data, _error, _variables, selection) => {
      selection?.release();
      return Promise.all([
        invalidateProjectResource(queryClient, projectId, "all"),
        ...[
          getListSceneObjectsQueryKey(projectId),
          getListLibraryAssetsQueryKey(),
          getListJobsQueryKey(),
          getListProjectGenerationJobsQueryKey(projectId),
        ].map((queryKey) => queryClient.invalidateQueries({ queryKey })),
      ]);
    },
  });
}
