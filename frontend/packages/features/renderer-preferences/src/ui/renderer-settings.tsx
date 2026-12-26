"use client";
import { useUserSettingsActions } from "@camera-path/actions";
import { useUserSettings } from "@camera-path/store";
import { Button } from "@camera-path/ui-kit";
import { useId } from "react";
import { GaussianDprSelect } from "./gaussian-dpr-select";
export function RendererSettings() {
  const settings = useUserSettings();
  const actions = useUserSettingsActions();
  const transitionStatus = useId();
  const choice =
    settings.pendingBootstrapRenderer ?? settings.webGpuTileRenderer;
  const switchAfterCheck = choice !== settings.webGpuTileRenderer;
  return (
    <>
      <label className="flex items-center gap-2 text-xs">
        <input
          aria-describedby={
            settings.authTransition ? transitionStatus : undefined
          }
          checked={choice}
          disabled={
            !settings.ready || settings.saving || settings.authTransition
          }
          className="accent-primary"
          onChange={(event) =>
            void actions.save({ webgpu_tile_renderer: event.target.checked })
          }
          type="checkbox"
        />
        Use WebGPU renderer (off: WebGL)
      </label>
      <GaussianDprSelect />
      {settings.authTransition && (
        <p
          id={transitionStatus}
          className="mt-3 text-xs text-muted-foreground"
          role="status"
        >
          Wait for the authentication request to finish before switching
          renderers.
        </p>
      )}
      {(settings.loading || settings.saving || switchAfterCheck) && (
        <p className="mt-3 text-xs text-muted-foreground" role="status">
          {switchAfterCheck
            ? "Checking session before switching renderer…"
            : settings.loading
              ? "Loading settings…"
              : "Saving…"}
        </p>
      )}
      {settings.error && (
        <div className="mt-3 space-y-2">
          <p className="text-xs text-destructive" role="alert">
            {settings.error.message}
          </p>
          {!settings.ready && (
            <Button onClick={actions.retry} size="sm" variant="outline">
              Retry
            </Button>
          )}
        </div>
      )}
    </>
  );
}
