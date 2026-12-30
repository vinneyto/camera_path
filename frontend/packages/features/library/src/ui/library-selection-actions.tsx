"use client";
import { ChevronDown } from "lucide-react";
import { useRef, useState } from "react";

import type { useDeleteLibraryAssetsMutation as useDeleteLibraryAssets } from "@camera-path/actions";
import type { LibraryAsset } from "@camera-path/types/api";
import { Button, ConfirmationDialog, ContextMenu } from "@camera-path/ui-kit";

interface LibrarySelectionActionsProps {
  selected: LibraryAsset[];
  onDeleted: () => void;
  deletion: ReturnType<typeof useDeleteLibraryAssets>;
}

export function LibrarySelectionActions({
  selected,
  onDeleted,
  deletion,
}: LibrarySelectionActionsProps) {
  const [confirmation, setConfirmation] = useState<LibraryAsset[] | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  function confirmDelete() {
    if (!confirmation?.length || deletion.isPending) return;
    deletion.mutate(
      confirmation.map((asset) => asset.id),
      {
        onSuccess: () => {
          setConfirmation(null);
          onDeleted();
        },
      },
    );
  }

  return (
    <>
      <ContextMenu
        label="Actions"
        enabled={!deletion.isPending}
        modal
        restoreFocusOnSelect={false}
        onSelect={() => {
          deletion.reset();
          setConfirmation([...selected]);
        }}
        trigger={
          <Button
            ref={trigger}
            variant="outline"
            size="sm"
            disabled={deletion.isPending}
            type="button"
          >
            Actions <ChevronDown className="size-3.5" />
          </Button>
        }
        items={[
          {
            id: "delete",
            label: "Delete selected",
            destructive: true,
            disabled: !selected.length || deletion.isPending,
          },
        ]}
      />
      <ConfirmationDialog
        open={confirmation !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmation(null);
        }}
        title={`Delete ${confirmation?.length ?? 0} library ${confirmation?.length === 1 ? "file" : "files"}?`}
        description="These files and every instance of them will be removed from all projects. This action cannot be undone."
        confirmLabel="Delete selected"
        pending={deletion.isPending}
        error={
          deletion.error
            ? deletion.error.message === "generation_input_in_use"
              ? "A source image is being used by an active generation job. Wait for it to finish."
              : "Could not delete the selected files. Please try again or reload the library."
            : undefined
        }
        onConfirm={confirmDelete}
        returnFocusRef={trigger}
      >
        <ul className="mt-3 max-h-48 space-y-1 overflow-y-auto text-xs">
          {confirmation?.map((asset) => (
            <li className="break-words" key={asset.id}>
              {asset.name}
            </li>
          ))}
        </ul>
      </ConfirmationDialog>
    </>
  );
}
