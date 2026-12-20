"use client";

import type { SceneObject } from "@camera-path/types/api";
import type { SceneSurfaceBounds } from "@camera-path/scene-runtime/surface";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { useEffect, useState } from "react";
import { SceneClouds } from "./scene-clouds";
import { SceneLightsContent } from "./scene-lights-content";

export function HistoricalSceneModels({
  clouds,
  objects,
}: {
  clouds: SceneObject[];
  objects: SceneObject[];
}) {
  const viewport = useViewportServices();
  const [snapshot, setSnapshot] = useState<{
    clouds: SceneObject[];
    bounds: Record<string, SceneSurfaceBounds>;
  }>();
  useEffect(
    () => () => {
      for (const { id } of clouds)
        viewport.setMessage(`scene-models.history.${id}`, null);
    },
    [clouds, viewport],
  );

  // Historical bounds fit only the rendered snapshot's lights, never the live camera.
  return (
    <>
      <SceneClouds
        clouds={clouds}
        readOnly
        preview={null}
        placed={null}
        resourceKeyForCloud={() => undefined}
        interactive={false}
        surfaceEvents={{}}
        onReady={(id, surface) => {
          setSnapshot((previous) => ({
            clouds,
            bounds: {
              ...(previous?.clouds === clouds ? previous.bounds : {}),
              [id]: surface.bounds,
            },
          }));
          viewport.setMessage(`scene-models.history.${id}`, null);
        }}
        onLoading={(id) =>
          viewport.setMessage(`scene-models.history.${id}`, null)
        }
        onError={(id, error) => {
          viewport.setMessage(`scene-models.history.${id}`, {
            text: `${clouds.find((c) => c.id === id)?.name ?? id}: ${error.message}`,
            error: true,
          });
        }}
      />
      <SceneLightsContent
        objects={objects}
        previewBounds={snapshot?.clouds === clouds ? snapshot.bounds : {}}
      />
    </>
  );
}
