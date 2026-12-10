"use client";

import {
  useAddAnchorMutation,
  useSceneObjectActionMutation,
} from "@camera-path/actions";
import { useCommentPinMutation } from "@camera-path/actions/mutations/comment-pins/use-comment-pin-mutation";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useAnchors, useSceneModels } from "@camera-path/api/resources";
import { useCommentPins } from "@camera-path/api/resources/use-comment-pins";
import type { MobilePointSelection } from "@camera-path/scene-runtime/viewport/mobile-point-provider";
import {
  Button,
  ConfirmationDialog,
  CONTEXT_MENU_Z_INDEX,
  DropdownMenu,
  Textarea,
} from "@camera-path/ui-kit";
import { Ellipsis, X } from "lucide-react";
import { useId, useRef, useState } from "react";
import { createSurfaceAnchor } from "../scene/create-surface-anchor";
import { usePointSheetPosition } from "./use-point-sheet-position";

export function MobilePointSheet({
  selection,
  onClose,
  onPosition,
}: {
  selection: MobilePointSelection;
  onClose: () => void;
  onPosition: (top: number | null) => void;
}) {
  const { canEdit } = useAuth();
  const ref = useRef<HTMLElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  usePointSheetPosition(ref, onPosition);
  const anchors = useAnchors();
  const models = useSceneModels();
  const pins = useCommentPins(true);
  const comment = useCommentPinMutation();
  const anchor = useAddAnchorMutation();
  const object = useSceneObjectActionMutation();
  const [draft, setDraft] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const busy = comment.isPending || anchor.isPending || object.isPending;

  const surface = selection.kind === "surface" ? selection : null;
  const pin =
    selection.kind === "comment" && pins.data?.status === 200
      ? pins.data.data.find((item) => item.id === selection.id)
      : undefined;
  const model = models.data?.data.find((item) => item.id === surface?.modelId);
  const fallback = model?.primitive
    ? "Primitive"
    : model?.format === "glb"
      ? "3D model"
      : model?.format
        ? "Gaussian splat"
        : "Scene object";
  const name = surface ? model?.name.trim() || fallback : "Comment pin";
  const description =
    model && "description" in model && typeof model.description === "string"
      ? model.description.trim()
      : "";
  const removeLabel = surface ? "Delete object" : "Delete comment pin";
  const error = anchor.error ?? comment.error ?? object.error;

  async function save() {
    const text = draft?.trim();
    if (!canEdit || !text || busy) return;
    if (surface) {
      await comment.mutateAsync({
        kind: "create",
        position: surface.hit.position,
        text,
      });
      onClose();
    } else if (pin) {
      await comment.mutateAsync({ kind: "update", id: pin.id, text });
      setDraft(null);
      closeButton.current?.focus();
    }
  }

  async function addAnchor() {
    if (busy || !canEdit || !surface) return;
    await anchor.mutateAsync(
      createSurfaceAnchor(
        anchors.data?.data ?? [],
        surface.hit.position,
        surface.hit.normal,
      ),
    );
    onClose();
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

  return (
    <section
      ref={ref}
      role="dialog"
      aria-labelledby={titleId}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !busy && !confirmDelete) onClose();
      }}
      className="mobile-point-sheet fixed inset-x-0 bottom-0 flex flex-col overflow-hidden rounded-t-3xl border bg-background shadow-xl"
      style={{ zIndex: CONTEXT_MENU_Z_INDEX - 1 }}
    >
      <header className="flex shrink-0 items-center justify-between gap-3 px-4 py-2">
        <h2
          id={titleId}
          className="truncate text-base font-semibold"
          title={name}
        >
          {name}
        </h2>
        <Button
          ref={closeButton}
          type="button"
          variant="ghost"
          aria-label="Close"
          className="size-11 shrink-0 rounded-full"
          onClick={onClose}
          disabled={busy}
        >
          <X aria-hidden="true" className="size-5" />
        </Button>
      </header>
      <div className="min-h-0 space-y-3 overflow-y-auto px-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
        {surface && canEdit && (
          <div className="grid grid-cols-2 gap-2">
            <Button
              type="button"
              className="h-11"
              disabled={busy}
              onClick={() => setDraft(draft ?? "")}
            >
              Add comment
            </Button>
            <Button
              type="button"
              className="h-11"
              disabled={busy}
              onClick={() => void addAnchor().catch(() => {})}
            >
              Add anchor
            </Button>
          </div>
        )}
        {draft !== null && canEdit ? (
          <form
            className="space-y-2"
            onSubmit={(event) => {
              event.preventDefault();
              void save().catch(() => {});
            }}
          >
            <Textarea
              aria-label="Comment text"
              placeholder="Write a comment"
              className="min-h-20 text-base"
              value={draft}
              disabled={busy}
              maxLength={2000}
              onChange={(event) => setDraft(event.target.value)}
            />
            <Button
              type="submit"
              className="h-11"
              disabled={busy || !draft.trim()}
            >
              Save
            </Button>
          </form>
        ) : pin ? (
          <div className="space-y-2">
            <p className="whitespace-pre-wrap break-words text-sm">
              {pin.text}
            </p>
            {canEdit && (
              <Button
                type="button"
                variant="outline"
                className="h-11"
                onClick={() => setDraft(pin.text)}
              >
                Edit
              </Button>
            )}
          </div>
        ) : !surface ? (
          <p className="text-sm text-muted-foreground">
            {pins.isPending ? "Loading comment…" : "Comment unavailable."}
          </p>
        ) : null}
        {description && (
          <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">
            {description}
          </p>
        )}
        {error && !confirmDelete && (
          <p role="alert" className="text-sm text-destructive">
            {error.message}
          </p>
        )}
        {canEdit && (pin || model) && (
          <DropdownMenu
            trigger={
              <Button
                ref={moreButton}
                type="button"
                variant="ghost"
                className="size-11"
                aria-label="More"
                disabled={busy}
              >
                <Ellipsis aria-hidden="true" className="size-5" />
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
      </div>
      <ConfirmationDialog
        open={confirmDelete}
        title={`${removeLabel}?`}
        description={
          surface
            ? "Remove this object from the project scene?"
            : "Remove this comment pin from the project?"
        }
        confirmLabel={removeLabel}
        onOpenChange={setConfirmDelete}
        onConfirm={() => void remove().catch(() => {})}
        pending={busy}
        returnFocusRef={moreButton}
        error={
          confirmDelete ? (comment.error ?? object.error)?.message : undefined
        }
      />
    </section>
  );
}
