"use client";

import type { CommentProjectLink } from "@camera-path/types/api";
import { Button, ContextMenu } from "@camera-path/ui-kit";
import { Modal } from "@camera-path/ui-kit/modal";
import { CONTEXT_MENU_Z_INDEX } from "@camera-path/ui-kit/z-order";
import { Link2, Paperclip, Plus } from "lucide-react";
import { useState, type RefObject } from "react";
import { CommentProjectPicker } from "./comment-project-picker";

export function CommentAttachmentMenu({
  triggerRef,
  locked,
  fileDisabled,
  onFile,
  project,
  onProject,
  menuZIndex = CONTEXT_MENU_Z_INDEX,
  modal = true,
}: {
  triggerRef: RefObject<HTMLButtonElement | null>;
  locked: boolean;
  fileDisabled: boolean;
  onFile: () => void;
  project?: CommentProjectLink;
  onProject: (project: CommentProjectLink) => void;
  menuZIndex?: number;
  modal?: boolean;
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  if (locked && pickerOpen) setPickerOpen(false);

  return (
    <>
      <ContextMenu
        align="start"
        side="top"
        zIndex={menuZIndex}
        modal={modal}
        enabled={!locked && !pickerOpen}
        restoreFocusOnSelect={false}
        onSelect={(id) => {
          if (id === "file") {
            triggerRef.current?.focus({ preventScroll: true });
            onFile();
          } else {
            setPickerOpen(true);
          }
        }}
        trigger={
          <Button
            ref={triggerRef}
            aria-label="Add attachment"
            type="button"
            variant="outline"
            size="icon"
            className="rounded-full"
            disabled={locked}
          >
            <Plus aria-hidden="true" className="size-4" />
          </Button>
        }
        items={[
          {
            id: "file",
            label: "Attach file",
            icon: <Paperclip />,
            disabled: fileDisabled,
          },
          {
            id: "project",
            label: "Link another project",
            icon: <Link2 />,
          },
        ]}
      />
      <Modal
        open={pickerOpen && !locked}
        onOpenChange={setPickerOpen}
        title="Link another project"
        returnFocusRef={triggerRef}
        zIndex={menuZIndex + 2}
      >
        {pickerOpen && !locked && (
          <CommentProjectPicker
            selected={project?.project_id}
            onCancel={() => setPickerOpen(false)}
            onSelect={(next) => {
              onProject(next);
              setPickerOpen(false);
            }}
          />
        )}
      </Modal>
    </>
  );
}
