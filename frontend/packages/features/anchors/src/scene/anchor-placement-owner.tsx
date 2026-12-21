import { useEditorActions } from "@camera-path/actions";
import { getLatestObservedProjectRevision } from "@camera-path/api/client/orval-fetch";
import type { useCommentPins } from "@camera-path/api/resources/use-comment-pins";
import type { AnchorPlacementPort } from "@camera-path/scene-runtime/viewport/viewport-anchor-placement";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { useProjectId } from "@camera-path/store";
import type { Anchor } from "@camera-path/types/project";
import { useEffectEvent, useLayoutEffect } from "react";
import { raisedMarkerPosition } from "../lib/raised-marker-position";
import type { MarkerDragSample } from "../lib/create-marker-drag";
import type { useMarkerDrag } from "./use-marker-drag";

export function AnchorPlacementOwner({
  pins,
  hiddenIds,
  drag,
  deletionPending,
}: {
  pins: ReturnType<typeof useCommentPins>["data"];
  hiddenIds: ReadonlySet<string>;
  drag: ReturnType<typeof useMarkerDrag>;
  deletionPending: boolean;
}) {
  const projectId = useProjectId();
  const { anchorPlacement } = useViewportServices();
  const actions = useEditorActions();
  const { setPreview } = drag;
  const read = useEffectEvent((id: string) => ({
    revision: pins?.headers.get("ETag"),
    pin:
      pins?.status === 200 && !hiddenIds.has(id)
        ? pins.data.find((item) => item.id === id)
        : undefined,
    busy: deletionPending || drag.isBusy(),
  }));
  const persist = useEffectEvent(drag.persist);

  useLayoutEffect(() => {
    let active: (() => void) | null = null;
    const port: AnchorPlacementPort = {
      begin(id, lifetime) {
        lifetime.assertWritable();
        actions.assertSceneEditContext(null);
        const { pin, revision, busy } = read(id);
        if (active || busy)
          throw new Error("Finish the current marker edit first.");
        if (!pin)
          throw new Error("Choose a saved comment marker in this project.");
        const version = Number(/^"(\d+)"$/.exec(revision ?? "")?.[1]);
        if (
          !revision ||
          !Number.isSafeInteger(version) ||
          version !== getLatestObservedProjectRevision(projectId)
        )
          throw new Error(
            "Wait for the current project revision before starting an anchor preview.",
          );

        const source = {
          kind: "comment" as const,
          marker: pin,
          base: pin.position,
        };
        actions.setActiveTool("anchor-height");
        const ownsTool = actions.captureSceneEditTool();
        let preview: MarkerDragSample | undefined;
        let committing = false;
        function assertContext() {
          lifetime.assertWritable();
          if (active !== release || !ownsTool())
            throw new Error("This anchor preview is no longer active.");
          actions.assertSceneEditContext("anchor-height");
        }
        function assertCurrent() {
          assertContext();
          const current = read(id);
          if (
            version !== getLatestObservedProjectRevision(projectId) ||
            current.revision !== revision ||
            !current.pin ||
            current.pin.position.some((value, i) => value !== source.base[i])
          )
            throw new Error(
              "Project revision changed; start a new anchor preview.",
            );
        }
        function release() {
          if (active !== release) return;
          active = null;
          lifetime.signal.removeEventListener("abort", release);
          stopWatching();
          setPreview(null);
          if (ownsTool()) actions.setActiveTool(null);
        }
        active = release;
        const stopWatching = actions.watchSceneEditContext(() => {
          try {
            assertContext();
          } catch {
            release();
          }
        });
        lifetime.signal.addEventListener("abort", release, { once: true });
        return Object.freeze({
          previewHeight(lift: number) {
            assertCurrent();
            if (committing)
              throw new Error("This anchor preview is already confirming.");
            const position = raisedMarkerPosition(source.base, lift);
            if (!(lift > 0) || !position)
              throw new TypeError("Anchor height must be positive and finite.");
            preview = { position, lift, icon: "anchor", commit: true };
            setPreview({ ...preview, id });
            return structuredClone({
              surfacePosition: source.base,
              position,
              lift,
            });
          },
          async confirm(): Promise<Anchor> {
            assertContext();
            if (committing)
              throw new Error("This anchor preview is already confirming.");
            if (!preview)
              throw new Error("Preview an anchor height before confirming.");
            committing = true;
            try {
              assertCurrent();
              const result = await persist(
                source,
                preview,
                revision,
                assertCurrent,
              );
              assertContext();
              const marker = result.status === 200 && result.data.marker;
              if (
                !marker ||
                !("surface_position" in marker) ||
                marker.id !== id ||
                marker.lift === undefined ||
                !marker.lift_axis ||
                !marker.surface_normal
              )
                throw new Error("The anchor placement was not saved.");
              const {
                lift,
                lift_axis,
                surface_normal,
                surface_position,
                label,
              } = marker;
              return structuredClone({
                id,
                lift,
                lift_axis,
                surface_normal,
                surface_position,
                label,
              });
            } finally {
              release();
              committing = false;
            }
          },
          cancel() {
            if (committing)
              throw new Error("This anchor preview is already confirming.");
            release();
          },
        });
      },
    };
    const disconnect = anchorPlacement.connect(port);
    return () => {
      disconnect();
      active?.();
    };
  }, [actions, anchorPlacement, projectId, setPreview]);
  return null;
}
