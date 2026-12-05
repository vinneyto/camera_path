"use client";

import type { ReactNode } from "react";
import type { ChatAttachment, Pipeline } from "@camera-path/types/api";
import type { Anchor, ChatHistoryMessage } from "@camera-path/types/project";
import { ChatComposerForm } from "@camera-path/ui-kit/chat-composer-form";
import { ChatPanelLayout } from "@camera-path/ui-kit/chat-panel-layout";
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
  composer: ReturnType<typeof useChatComposer>;
  headerAction?: ReactNode;
  pipelines?: Pipeline[];
  onConfirm?: (id: string) => void;
  onContinue?: (image: ChatAttachment, anchorId?: string | null) => void;
}

export function ChatPanel({
  anchors,
  error,
  messages,
  pending,
  composer,
  headerAction,
  pipelines = [],
  onConfirm,
  onContinue,
}: ChatPanelProps) {
  return (
    <ChatPanelLayout
      title="Trajectory agent"
      subtitle="Build the scene and camera path"
      emptyMessage="Place at least two anchors, reference them below, and ask for a spline or spiral."
      pendingMessage={pending ? "Agent is editing the scene…" : undefined}
      messageCount={messages.length}
      headerAction={headerAction}
      className="md:border-l"
      composer={
        <EditorOnly>
          <ChatComposerForm
            message={composer.message}
            disabled={pending}
            label="Message to trajectory agent"
            placeholder="Create a smooth path from @A through @B…"
            onChange={composer.changeMessage}
            onSubmit={composer.submit}
            content={
              <>
                <fieldset disabled={pending}>
                  <AnchorReferencePicker
                    anchors={anchors}
                    onSelect={composer.insertAnchor}
                  />
                </fieldset>
                {composer.files.length > 0 && (
                  <ChatImageAttachments
                    files={composer.files}
                    disabled={pending}
                    onRemove={composer.removeFile}
                  />
                )}
                {composer.attachmentError && (
                  <p className="text-[10px] text-destructive">
                    {composer.attachmentError}
                  </p>
                )}
                {error && (
                  <p className="text-[10px] leading-4 text-destructive">
                    {error}
                  </p>
                )}
              </>
            }
            actions={
              <ChatImageInput
                files={composer.files}
                disabled={pending}
                onAdd={composer.addFiles}
              />
            }
          />
        </EditorOnly>
      }
    >
      {messages.map((item) => (
        <ChatMessageGroup
          key={item.id}
          message={item}
          pipelines={pipelines.filter((p) => p.message_id === item.id)}
          onConfirm={onConfirm}
          onContinue={onContinue}
          disabled={pending}
        />
      ))}
    </ChatPanelLayout>
  );
}
