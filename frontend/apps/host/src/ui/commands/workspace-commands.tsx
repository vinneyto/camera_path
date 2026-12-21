"use client";
import { Slot } from "@camera-path/slots";
import { CommandsProvider } from "@camera-path/commands";
import { useCommentScenePreview } from "@camera-path/store";

export function WorkspaceCommands({
  floatingOnMobile,
}: {
  floatingOnMobile?: boolean;
}) {
  // These commands target the canonical project, not the read-only preview.
  if (useCommentScenePreview()) return null;
  return (
    <CommandsProvider floatingOnMobile={floatingOnMobile}>
      <Slot name="project.commands" />
    </CommandsProvider>
  );
}
