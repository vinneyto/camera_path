"use client";
import { Slot } from "@camera-path/slots";
import { CommandsProvider } from "@camera-path/commands";

export function WorkspaceCommands({
  floatingOnMobile,
}: {
  floatingOnMobile?: boolean;
}) {
  return (
    <CommandsProvider floatingOnMobile={floatingOnMobile}>
      <Slot name="project.commands" />
    </CommandsProvider>
  );
}
