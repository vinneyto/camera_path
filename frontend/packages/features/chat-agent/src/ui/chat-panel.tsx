"use client";

import { Paperclip } from "lucide-react";
import { useRef, type ReactNode } from "react";
import type { ChatAttachment, LibraryAsset } from "@camera-path/types/api";
import type { Anchor, ChatHistoryMessage } from "@camera-path/types/project";
import { MessageComposer } from "@camera-path/ui-kit/message-composer";
import { Button } from "@camera-path/ui-kit";
import { ChatPanelLayout } from "@camera-path/ui-kit/chat-panel-layout";
import { CHAT_MAX_IMAGES } from "../constants";
import type { useChatComposer } from "../model/use-chat-composer";
import { EditorOnly } from "../ports/editor-only";
import { AnchorReferencePicker } from "./anchor-reference-picker";
import { ChatImageAttachments } from "./chat-image-attachments";
import { ChatImageInput } from "./chat-image-input";
import { ChatMessageGroup } from "./chat-message-group";

export interface ChatPanelProps {
  anchors: Anchor[];
  error: string | null;
  messages: ChatHistoryMessage[];
  pending: boolean;
  reviewLocked?: boolean;
  onResumeSaved?: () => void;
  composer: ReturnType<typeof useChatComposer>;
  headerAction?: ReactNode;
  onUseJobImage?: (asset: LibraryAsset) => void;
  onContinue?: (image: ChatAttachment) => void;
}

export function ChatPanel({
  anchors,
  error,
  messages,
  pending,
  reviewLocked,
  onResumeSaved,
  composer,
  headerAction,
  onUseJobImage,
  onContinue,
}: ChatPanelProps) {
  const imageInput = useRef<HTMLInputElement>(null);
  const locked = pending || reviewLocked || !!onResumeSaved;

  return (
    <ChatPanelLayout
      title="Trajectory agent"
      subtitle="Build the scene and camera path"
      emptyMessage="Place at least two anchors, reference them below, and ask for a spline or spiral."
      pendingMessage={
        reviewLocked
          ? "Scene review is read-only."
          : pending
            ? "Agent is editing the scene…"
            : undefined
      }
      messageCount={messages.length}
      headerAction={headerAction}
      className="md:border-l"
      composer={
        <EditorOnly>
          <MessageComposer
            message={composer.message}
            disabled={locked}
            label="Message to trajectory agent"
            placeholder="Create a smooth path from @A through @B…"
            onChange={composer.changeMessage}
            onSubmit={composer.submit}
            submitOnEnter
            content={
              <>
                <ChatImageInput
                  ref={imageInput}
                  disabled={locked}
                  onAdd={composer.addFiles}
                />
                <fieldset disabled={locked}>
                  <AnchorReferencePicker
                    anchors={anchors}
                    onSelect={composer.insertAnchor}
                  />
                </fieldset>
                {composer.files.length > 0 && (
                  <ChatImageAttachments
                    files={composer.files}
                    disabled={locked}
                    onRemove={composer.removeFile}
                  />
                )}
                {composer.attachmentError && (
                  <p className="text-[10px] text-destructive">
                    {composer.attachmentError}
                  </p>
                )}
                {onResumeSaved ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={pending || reviewLocked}
                    onClick={onResumeSaved}
                  >
                    Send saved prompt to agent
                  </Button>
                ) : (
                  error && (
                    <p className="text-[10px] leading-4 text-destructive">
                      {error}
                    </p>
                  )
                )}
              </>
            }
            actions={[
              {
                id: "attach-images",
                label: "Attach images",
                icon: <Paperclip className="size-3.5" />,
                disabled: composer.files.length >= CHAT_MAX_IMAGES,
                onClick: () => imageInput.current?.click(),
              },
            ]}
          />
        </EditorOnly>
      }
    >
      {messages.map((item) => (
        <ChatMessageGroup
          key={item.id}
          message={item}
          onUseJobImage={onUseJobImage}
          onContinue={onContinue}
          disabled={locked}
        />
      ))}
    </ChatPanelLayout>
  );
}
