"use client";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useAnchors, useChatHistory } from "@camera-path/api/resources";
import { useProjectId, useSceneReviewActive } from "@camera-path/store";

import { useSendChatMessageMutation } from "@camera-path/actions";
import type { ChatAttachment, LibraryAsset } from "@camera-path/types/api";
import { useChatComposer } from "../model/use-chat-composer";
import { ResponsiveChatPanel } from "./responsive-chat-panel";
export function ChatSidebar() {
  const canEdit = useAuth().canEdit;
  const review = useSceneReviewActive();
  const anchorQuery = useAnchors();
  const history = useChatHistory();
  const mutation = useSendChatMessageMutation(useProjectId());
  const composer = useChatComposer({
    pending: mutation.isPending || !!review || mutation.hasPausedMessage,
    onSend: async (id, message, onAccepted, files) => {
      await mutation
        .mutateAsync({
          id,
          message,
          onAccepted,
          files,
        })
        .catch(() => undefined);
    },
  });
  const error = mutation.error ?? history.error ?? anchorQuery.error;
  function continueImage(image: ChatAttachment) {
    void mutation
      .mutateAsync({
        id: crypto.randomUUID(),
        message: "Generate a 3D model from this image.",
        attachmentIds: [image.id],
        onAccepted: () => undefined,
      })
      .catch(() => undefined);
  }
  function continueJobImage(asset: LibraryAsset) {
    void mutation
      .mutateAsync({
        id: crypto.randomUUID(),
        message: `Generate a 3D model from the library image "${asset.name}" (asset ID ${asset.id}).`,
        onAccepted: () => undefined,
      })
      .catch(() => undefined);
  }
  if (!canEdit) return null;
  return (
    <ResponsiveChatPanel
      anchors={anchorQuery.data?.data ?? []}
      messages={history.data?.data ?? []}
      composer={composer}
      pending={mutation.isPending}
      reviewLocked={!!review}
      onResumeSaved={
        mutation.hasPausedMessage ? mutation.resumeSavedMessage : undefined
      }
      onUseJobImage={continueJobImage}
      onContinue={continueImage}
      error={
        error instanceof Error
          ? error.message
          : error
            ? "Could not load the project chat"
            : null
      }
    />
  );
}
