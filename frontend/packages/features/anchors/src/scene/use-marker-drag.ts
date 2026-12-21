"use client";

import { useConvertSceneMarker, useEditorActions } from "@camera-path/actions";
import { useOnSceneWriteRetirement } from "@camera-path/actions/use-on-scene-write-retirement";
import { useSceneWriteGuard } from "@camera-path/actions/use-scene-write-guard";
import { ApiError } from "@camera-path/api/client/orval-fetch";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { useEditorTool, useMobilePointSelection } from "@camera-path/store";
import type { CommentPin } from "@camera-path/types/api";
import type { Anchor } from "@camera-path/types/project";
import { useThree } from "@react-three/fiber";
import { useEffect, useRef, useState, type ComponentProps } from "react";
import { bindMarkerPointer } from "../lib/bind-marker-pointer";
import {
  createMarkerDrag,
  type MarkerDragSample,
  type MarkerDragSource,
} from "../lib/create-marker-drag";

export type MarkerSource = MarkerDragSource &
  (
    { kind: "comment"; marker: CommentPin } | { kind: "anchor"; marker: Anchor }
  );

export type MarkerPointerProps = Pick<
  ComponentProps<"button">,
  "onPointerDown" | "onClickCapture"
>;

export function useMarkerDrag(enabled: boolean) {
  const camera = useThree((state) => state.camera);
  const canvas = useThree((state) => state.gl.domElement);
  const invalidate = useThree((state) => state.invalidate);
  const viewport = useViewportServices();
  const { activeTool } = useEditorTool();
  // While the mobile sheet owns input, neither an anchor nor the selected pin
  // may start a drag that would dismiss the sheet and its unsaved text.
  const mobileSelection = useMobilePointSelection();
  const canDrag = enabled && mobileSelection === null;
  const { setActiveTool } = useEditorActions();
  const mutation = useConvertSceneMarker();
  const allowed = useSceneWriteGuard();
  const [preview, setPreview] = useState<
    (MarkerDragSample & { id: string }) | null
  >(null);
  // Keep the source component and its final preview mounted while the two
  // independently refreshed resource lists reconcile the committed conversion.
  const [pending, setPending] = useState<MarkerSource | null>(null);
  const gesture = useRef<{ cancel: () => void; locked: boolean } | null>(null);
  const suppressed = useRef<string | null>(null);
  const busy = useRef(false);
  useOnSceneWriteRetirement(() => gesture.current?.cancel());

  async function persist(
    source: MarkerSource,
    commit: MarkerDragSample,
    revision: string,
    assertCurrent?: () => void,
  ) {
    const id = source.marker.id;
    setPreview({ ...commit, id });
    setPending(source);
    busy.current = true;
    viewport.setMessage("marker.conversion", null);
    const token = { marker_id: id, client_conversion_id: crypto.randomUUID() };
    try {
      return await mutation.mutateAsync({
        revision,
        sourcePosition: source.base,
        ...(assertCurrent ? { assertCurrent } : {}),
        request:
          source.kind === "anchor"
            ? { ...token, destination: "comment" }
            : { ...token, destination: "anchor", lift: commit.lift },
      });
    } finally {
      busy.current = false;
      setPending(null);
      setPreview(null);
    }
  }

  useEffect(() => {
    if (
      !canDrag ||
      (activeTool !== null && activeTool !== "anchor-height") ||
      (gesture.current?.locked && activeTool !== "anchor-height")
    )
      gesture.current?.cancel();
  }, [activeTool, canDrag]);
  useEffect(() => () => gesture.current?.cancel(), []);
  useEffect(() => {
    invalidate();
  }, [invalidate, preview]);

  function interaction(
    id: string,
    revision: string | null,
    source: MarkerSource,
  ): MarkerPointerProps {
    return {
      onPointerDown(event) {
        event.stopPropagation();
        if (!event.isPrimary || event.button !== 0 || gesture.current) return;
        suppressed.current = null;
        if (
          !allowed() ||
          !revision ||
          !canDrag ||
          busy.current ||
          activeTool !== null
        )
          return;
        viewport.events.emit("stopOrbitInertia", undefined);
        camera.updateMatrixWorld();
        const drag = createMarkerDrag(
          camera,
          canvas.getBoundingClientRect(),
          source,
          {
            x: event.clientX,
            y: event.clientY,
          },
        );
        if (!drag) return;
        const current = { cancel: () => {}, locked: false };
        gesture.current = current;
        current.cancel = bindMarkerPointer(
          event.currentTarget,
          event.pointerId,
          drag,
          (sample) => {
            if (sample && !current.locked) {
              current.locked = true;
              setActiveTool("anchor-height");
            }
            setPreview(sample ? { ...sample, id } : null);
          },
          (suppressClick, commit) => {
            gesture.current = null;
            if (suppressClick) suppressed.current = id;
            if (current.locked) setActiveTool(null);
            if (!commit || !allowed()) {
              setPreview(null);
              return;
            }
            void persist(source, commit, revision).catch((error: unknown) => {
              viewport.setMessage("marker.conversion", {
                text:
                  error instanceof ApiError
                    ? error.message
                    : "Could not confirm conversion. Marker lists were refreshed; reload if needed.",
                error: true,
                aboveTimeline: true,
              });
            });
          },
        );
      },
      onClickCapture(event) {
        // Browsers can synthesize a click after pointer capture moves the same
        // button; never open a thread or activate an anchor after a drag.
        if (event.detail === 0 || suppressed.current !== id) return;
        event.preventDefault();
        event.stopPropagation();
      },
    };
  }

  return {
    preview,
    pending,
    interaction,
    isBusy: () => busy.current || gesture.current !== null,
    setPreview,
    persist,
  };
}
