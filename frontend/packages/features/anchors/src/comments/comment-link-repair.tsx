"use client";

import type { CommentProjectLink } from "@camera-path/types/api";
import { MAX_COMMENT_TEXT_LENGTH } from "@camera-path/types/editor-state";
import { Button } from "@camera-path/ui-kit";
import { MessageComposer } from "@camera-path/ui-kit/message-composer";
import { Modal } from "@camera-path/ui-kit/modal";
import { CONTEXT_MENU_Z_INDEX } from "@camera-path/ui-kit/z-order";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { COMMENT_SEND_ERRORS } from "./comment-file-limits";
import { CommentProjectDraft } from "./comment-project-draft";
import { CommentProjectPicker } from "./comment-project-picker";
import type { CommentLinkEdit } from "./use-comment-submission";

export function CommentLinkRepair({
  title,
  text,
  unavailableId,
  disabled,
  pending,
  onSend,
  children,
}: {
  title: string;
  text: string;
  unavailableId?: string | null;
  disabled?: boolean;
  pending?: boolean;
  onSend: (repair: CommentLinkEdit) => Promise<string | undefined>;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState(text);
  const [project, setProject] = useState<CommentProjectLink | null>();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [error, setError] = useState<string>();
  const pickerTrigger = useRef<HTMLButtonElement>(null);
  const active = useRef<object | undefined>(undefined);

  useLayoutEffect(() => {
    if (!open || disabled) return;
    active.current = {};
    return () => {
      active.current = undefined;
    };
  }, [open, disabled]);

  function changeOpen(next: boolean) {
    if (pending) return;
    if (!next) {
      active.current = undefined;
      setPickerOpen(false);
    }
    setOpen(next);
  }

  async function send() {
    const stamp = active.current;
    if (!stamp || pending || project === undefined || !message.trim()) return;
    setError(undefined);
    const result = await onSend({
      text: message,
      projectId: project?.project_id,
      assertOpen: () => {
        if (stamp !== active.current)
          throw new Error("This recovered draft is no longer open.");
      },
    });
    if (stamp !== active.current) return;
    if (result === "blocked")
      setError(
        "The draft was not sent. Review the current project and try again.",
      );
    else if (result && result in COMMENT_SEND_ERRORS)
      setError(COMMENT_SEND_ERRORS[result as keyof typeof COMMENT_SEND_ERRORS]);
  }

  const zIndex = CONTEXT_MENU_Z_INDEX + 8;
  return (
    <Modal
      title={title}
      open={open && !disabled}
      onOpenChange={changeOpen}
      zIndex={zIndex}
      trigger={
        <Button type="button" size="sm" disabled={disabled || pending}>
          {title}
        </Button>
      }
    >
      <MessageComposer
        splitControls
        className="p-0 border-0"
        label="Recovered comment text"
        placeholder="Write a comment"
        sendLabel="Send comment"
        message={message}
        onChange={setMessage}
        disabled={Boolean(pending)}
        sendDisabled={project === undefined}
        maxLength={MAX_COMMENT_TEXT_LENGTH}
        onSubmit={(event) => {
          // This portal lives under the ordinary composer in the React tree.
          event.stopPropagation();
          event.preventDefault();
          void send();
        }}
        content={
          <div className="space-y-2 text-xs">
            {children}
            {project !== null && (
              <CommentProjectDraft
                name={project?.name ?? "Unavailable project"}
                locked={Boolean(pending)}
                onRemove={() => {
                  setProject(null);
                  pickerTrigger.current?.focus();
                }}
              />
            )}
            <Button
              ref={pickerTrigger}
              type="button"
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={() => setPickerOpen(true)}
            >
              {project === null
                ? "Link another project"
                : "Replace project link"}
            </Button>
            {error && (
              <p role="alert" className="text-destructive">
                {error}
              </p>
            )}
          </div>
        }
      />
      <Modal
        open={pickerOpen && !pending}
        onOpenChange={setPickerOpen}
        title="Link another project"
        zIndex={zIndex + 2}
        returnFocusRef={pickerTrigger}
      >
        {pickerOpen && !pending && (
          <CommentProjectPicker
            excluded={unavailableId ?? undefined}
            selected={project?.project_id}
            onCancel={() => setPickerOpen(false)}
            onSelect={(next) => {
              setProject(next);
              setPickerOpen(false);
            }}
          />
        )}
      </Modal>
    </Modal>
  );
}
