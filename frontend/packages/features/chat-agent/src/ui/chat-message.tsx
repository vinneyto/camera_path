"use client";

import { ChatMarkdown } from "@camera-path/feature-chat-agent/ui/chat-markdown";
import type { ChatHistoryMessage } from "@camera-path/types/project";
import { ChatLine } from "@camera-path/ui-kit/chat-line";
import type { ChatAttachment } from "@camera-path/types/api";
import { ChatImage } from "./chat-image";

export function ChatMessage({
  content,
  role,
  selected_object,
  attachments,
  onContinue,
  disabled,
}: Pick<ChatHistoryMessage, "content" | "role" | "id"> &
  Partial<Pick<ChatHistoryMessage, "selected_object" | "attachments">> & {
    onContinue?: (image: ChatAttachment, anchorId?: string | null) => void;
    disabled?: boolean;
  }) {
  return (
    <ChatLine role={role}>
      {selected_object && (
        <p className="mb-1 text-[10px] text-muted-foreground">
          Selected: {selected_object.name}
        </p>
      )}
      {attachments?.map((image) => (
        <ChatImage
          key={image.id}
          image={image}
          disabled={disabled}
          onContinue={onContinue ? () => onContinue(image) : undefined}
        />
      ))}
      {role === "assistant" ? (
        <ChatMarkdown content={content} />
      ) : (
        <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">
          {content}
        </p>
      )}
    </ChatLine>
  );
}
