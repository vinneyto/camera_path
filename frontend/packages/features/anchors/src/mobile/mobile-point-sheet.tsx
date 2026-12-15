"use client";

import { useSceneObjectActionMutation } from "@camera-path/actions";
import { useCommentPinMutation } from "@camera-path/actions/mutations/comment-pins/use-comment-pin-mutation";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useSceneModels } from "@camera-path/api/resources";
import { useCommentPins } from "@camera-path/api/resources/use-comment-pins";
import type { PointFrame } from "@camera-path/scene-runtime/viewport/viewport-provider";
import type { MobilePointSelection } from "@camera-path/types/editor-state";
import {
  Button,
  ConfirmationDialog,
  CONTEXT_MENU_Z_INDEX,
  DropdownMenu,
} from "@camera-path/ui-kit";
import { MessageComposer } from "@camera-path/ui-kit/message-composer";
import { Ellipsis, X } from "lucide-react";
import { useId, useRef, useState, type Ref } from "react";
import { createPortal, flushSync } from "react-dom";
import { MOBILE_POINT_MARKER_SIZE } from "../constants";
import { usePointSheetPosition } from "./use-point-sheet-position";

// Clear the standard portaled app dialogs as well as the scene controls.
const SHEET_Z_INDEX = CONTEXT_MENU_Z_INDEX + 3;

export function MobilePointSheet({
  selection,
  onClose,
  inputRef,
  onFrameChange,
}: {
  selection: MobilePointSelection;
  onClose: () => void;
  inputRef?: Ref<HTMLTextAreaElement>;
  onFrameChange?: (frame: PointFrame | null) => void;
}) {
  const { canEdit } = useAuth();
  const ref = useRef<HTMLElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  const savedCommentInput = useRef<HTMLTextAreaElement>(null);
  const titleId = useId();

  const models = useSceneModels();
  const pins = useCommentPins(true);
  const comment = useCommentPinMutation();
  const object = useSceneObjectActionMutation();
  const [draft, setDraft] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const busy = comment.isPending || object.isPending;

  const surface = selection.kind === "surface" ? selection : null;
  const pin =
    selection.kind === "comment" && pins.data?.status === 200
      ? pins.data.data.find((item) => item.id === selection.id)
      : undefined;
  usePointSheetPosition(
    ref,
    surface?.hit.position ?? pin?.position,
    MOBILE_POINT_MARKER_SIZE[selection.kind] / 2,
    onFrameChange,
  );
  const model = models.data?.data.find((item) => item.id === surface?.modelId);
  const fallback = model?.primitive
    ? "Primitive"
    : model?.format === "glb"
      ? "3D model"
      : model?.format
        ? "Gaussian splat"
        : "Scene object";
  const name = surface ? model?.name.trim() || fallback : "Comment pin";
  const removeLabel = surface ? "Delete object" : "Delete comment pin";
  const error = comment.error ?? object.error;

  async function save() {
    const text = draft?.trim();
    if (!canEdit || !text || busy) return;
    if (surface) {
      await comment.mutateAsync({
        kind: "create",
        position: surface.hit.position,
        sceneObjectId: surface.modelId,
        text,
      });
      onClose();
    } else if (pin) {
      await comment.mutateAsync({ kind: "update", id: pin.id, text });
      setDraft(null);
      closeButton.current?.focus();
    }
  }

  async function remove() {
    if (busy || !canEdit) return;
    if (surface && model) {
      await object.mutateAsync({ type: "remove", cloudId: model.id });
    } else if (pin) {
      await comment.mutateAsync({ kind: "delete", id: pin.id });
    } else {
      return;
    }
    onClose();
  }

  if (typeof document === "undefined") return null;

  return createPortal(
    <section
      ref={ref}
      role="dialog"
      aria-labelledby={titleId}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !busy && !confirmDelete) {
          event.stopPropagation();
          onClose();
        }
      }}
      className="mobile-point-sheet fixed bottom-0 left-0 flex max-h-[100dvh] w-full flex-col overflow-hidden rounded-t-2xl border bg-background text-foreground shadow-xl"
      style={{ zIndex: SHEET_Z_INDEX }}
    >
      <header className="shrink-0 border-b pt-2">
        <div
          aria-hidden="true"
          className="mx-auto mb-1 h-1 w-9 rounded-full bg-muted-foreground/30"
        />
        <div className="flex items-center justify-between gap-2 px-3 py-2.5">
          <h2
            id={titleId}
            className="truncate text-xs font-semibold"
            title={name}
          >
            {name}
          </h2>
          <div className="flex shrink-0 items-center gap-1">
            {canEdit && (pin || model) && (
              <DropdownMenu
                zIndex={SHEET_Z_INDEX + 1}
                trigger={
                  <Button
                    ref={moreButton}
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-10"
                    aria-label="More"
                    disabled={busy}
                  >
                    <Ellipsis aria-hidden="true" className="size-4" />
                  </Button>
                }
                items={[
                  {
                    label: removeLabel,
                    destructive: true,
                    onSelect: () => {
                      comment.reset();
                      object.reset();
                      setConfirmDelete(true);
                    },
                  },
                ]}
              />
            )}
            <Button
              ref={closeButton}
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Close"
              className="size-10"
              onClick={onClose}
              disabled={busy}
            >
              <X aria-hidden="true" className="size-4" />
            </Button>
          </div>
        </div>
      </header>
      <div className="min-h-0 space-y-2 overflow-y-auto overscroll-contain p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        {canEdit && (surface || draft !== null) ? (
          <MessageComposer
            className="border-t-0 p-0"
            message={draft ?? ""}
            label="Comment text"
            placeholder="Write a comment"
            sendLabel="Send comment"
            inputRef={surface ? inputRef : savedCommentInput}
            disabled={busy}
            maxLength={2000}
            onChange={setDraft}
            onSubmit={(event) => {
              event.preventDefault();
              void save().catch(() => {});
            }}
          />
        ) : pin && canEdit ? (
          <button
            type="button"
            className="block min-h-10 w-full whitespace-pre-wrap rounded-xl border border-input px-2.5 py-2 text-left text-base wrap-anywhere shadow-xs focus-visible:outline-2 focus-visible:outline-ring"
            disabled={busy}
            onClick={() => {
              // The composer must mount and focus inside this gesture for iOS.
              flushSync(() => setDraft(pin.text));
              savedCommentInput.current?.focus({ preventScroll: true });
            }}
          >
            <span className="sr-only">Edit comment: </span>
            {pin.text}
          </button>
        ) : pin ? (
          <p className="whitespace-pre-wrap break-words text-sm">{pin.text}</p>
        ) : !surface ? (
          <p className="text-sm text-muted-foreground">
            {pins.isPending ? "Loading comment…" : "Comment unavailable."}
          </p>
        ) : null}
        {error && !confirmDelete && (
          <p role="alert" className="text-sm text-destructive">
            {error.message}
          </p>
        )}
      </div>
      <ConfirmationDialog
        open={confirmDelete}
        zIndex={SHEET_Z_INDEX + 3}
        title={`${removeLabel}?`}
        description={
          surface
            ? "Remove this object from the project scene?"
            : "Remove this comment pin from the project?"
        }
        confirmLabel={removeLabel}
        confirmVariant="destructive-outline"
        onOpenChange={setConfirmDelete}
        onConfirm={() => void remove().catch(() => {})}
        pending={busy}
        returnFocusRef={moreButton}
        error={
          confirmDelete ? (comment.error ?? object.error)?.message : undefined
        }
      />
    </section>,
    document.body,
  );
}
