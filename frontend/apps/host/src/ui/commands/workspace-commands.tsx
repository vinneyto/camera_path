"use client";
import { Slot } from "@camera-path/slots";
import { CommandsProvider } from "@camera-path/commands";
import { useSceneReview } from "@camera-path/store/use-scene-review";

export function WorkspaceCommands({
  floatingOnMobile,
}: {
  floatingOnMobile?: boolean;
}) {
  const review = useSceneReview();
  return (
    <CommandsProvider floatingOnMobile={floatingOnMobile} suspended={!!review}>
      <Slot name="project.commands" />
    </CommandsProvider>
  );
}
