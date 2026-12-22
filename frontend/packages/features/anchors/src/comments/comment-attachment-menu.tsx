"use client";

import type { CommentProjectLink } from "@camera-path/types/api";
import { Button, DropdownMenu } from "@camera-path/ui-kit";
import { Modal } from "@camera-path/ui-kit/modal";
import { CONTEXT_MENU_Z_INDEX } from "@camera-path/ui-kit/z-order";
import { Camera, Link2, Paperclip, Plus } from "lucide-react";
import { useRef, useState, type RefObject } from "react";
import { CommentProjectPicker } from "./comment-project-picker";

export function CommentAttachmentMenu({
  triggerRef,
  locked,
  screenshotDisabled,
  fileDisabled,
  onScreenshot,
  onScreenshotFocus,
  onFile,
  project,
  onProject,
  menuZIndex = CONTEXT_MENU_Z_INDEX,
}: {
  triggerRef: RefObject<HTMLButtonElement | null>;
  locked: boolean;
  screenshotDisabled: boolean;
  fileDisabled: boolean;
  onScreenshot: () => void;
  onScreenshotFocus?: () => void;
  onFile: () => void;
  project?: CommentProjectLink;
  onProject: (project: CommentProjectLink) => void;
  menuZIndex?: number;
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const selectedAction = useRef<"project" | "screenshot" | undefined>(
    undefined,
  );
  if (locked && pickerOpen) setPickerOpen(false);

  return (
    <>
      <DropdownMenu
        align="start"
        side="top"
        zIndex={menuZIndex}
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
        onCloseAutoFocus={(event) => {
          const action = selectedAction.current;
          selectedAction.current = undefined;
          if (action === "project") event.preventDefault();
          if (action === "screenshot" && onScreenshotFocus) {
            event.preventDefault();
            onScreenshotFocus();
          }
        }}
        items={[
          {
            label: "Screenshot",
            icon: <Camera />,
            disabled: locked || screenshotDisabled,
            onSelect: () => {
              selectedAction.current = "screenshot";
              onScreenshot();
            },
          },
          {
            label: "Attach file",
            icon: <Paperclip />,
            disabled: locked || fileDisabled,
            onSelect: onFile,
          },
          {
            label: "Link another project",
            icon: <Link2 />,
            disabled: locked,
            onSelect: () => {
              selectedAction.current = "project";
              setPickerOpen(true);
            },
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
