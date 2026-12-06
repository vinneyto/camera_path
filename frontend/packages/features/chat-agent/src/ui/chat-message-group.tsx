"use client";
import type { ChatAttachment, LibraryAsset } from "@camera-path/types/api";
import type { ChatHistoryMessage } from "@camera-path/types/project";
import { ChatMessage } from "./chat-message";
import { ChatJobCard } from "./chat-job-card";

export function ChatMessageGroup({
  message,
  onUseJobImage,
  onContinue,
  disabled,
}: {
  message: ChatHistoryMessage;
  onUseJobImage?: (asset: LibraryAsset) => void;
  onContinue?: (image: ChatAttachment) => void;
  disabled?: boolean;
}) {
  return (
    <>
      <ChatMessage {...message} onContinue={onContinue} disabled={disabled} />
      {message.job_ids?.map((id) => (
        <ChatJobCard
          key={id}
          id={id}
          onUseImage={onUseJobImage}
          disabled={disabled}
        />
      ))}
    </>
  );
}
