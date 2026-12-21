"use client";
import { useRef, useState } from "react";
import { useProjectId } from "@camera-path/store";
import { trajectoryObjectId } from "@camera-path/types/trajectory-object-id";
import { useQueryClient } from "@tanstack/react-query";
import {
  SceneWriteRetiredError,
  useSceneWriteMutation,
} from "../../use-scene-write-mutation";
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
  resumeSaved?: true;
}

export function useSendChatMessage(explicitProjectId?: string) {
  const uploads = useRef(
    new WeakMap<
      File,
      { projectId: string; promise: ReturnType<typeof uploadChatImage> }
    >(),
  );
  const projectId = useProjectId(explicitProjectId);
  const paused = useRef<{
    id: string;
    message: string;
    context: { selected_object_id: string | null; attachment_ids: string[] };
  } | null>(null);
  const [hasPausedMessage, setHasPausedMessage] = useState(false);
  const queryClient = useQueryClient();
  const actions = useEditorActions();
  const mutation = useSceneWriteMutation({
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
        resumeSaved,
      }: SendChatMessageVariables,
      _mutation,
      assertAllowed,
    ) => {
      if (resumeSaved) {
        const saved = paused.current;
        if (!saved || saved.id !== id) throw new SceneWriteRetiredError();
        assertAllowed();
        // Consume before dispatch. A response loss after this point is not a
        // review-paused prompt and must not trigger another agent run.
        paused.current = null;
        setHasPausedMessage(false);
        return {
          response: await projectApi.chat(
            projectId,
            saved.id,
            saved.message,
            saved.context,
          ),
          selectedObjectId: saved.context.selected_object_id,
        };
      }
      if (paused.current)
        throw new Error("Resume the saved prompt before sending another one.");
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
      try {
        assertAllowed();
      } catch (error) {
        if (error instanceof SceneWriteRetiredError) {
          paused.current = { id, message, context };
          setHasPausedMessage(true);
        }
        throw error;
      }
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
  return {
    ...mutation,
    hasPausedMessage,
    resumeSavedMessage() {
      const saved = paused.current;
      if (!saved) return;
      mutation.mutate({
        id: saved.id,
        message: saved.message,
        selectedObjectId: saved.context.selected_object_id,
        onAccepted: () => {},
        resumeSaved: true,
      });
    },
  };
}
