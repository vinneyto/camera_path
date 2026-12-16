"use client";
import type { SceneObject } from "@camera-path/types/api";
import { Input } from "@camera-path/ui-kit";

export function SceneLightFields({
  light,
  position,
}: {
  light: NonNullable<SceneObject["light"]>;
  position: SceneObject["position"];
}) {
  const vector = light.type === "directional" ? light.direction : position;
  const label = light.type === "directional" ? "Direction" : "Position";
  return (
    <>
      <label className="block space-y-1">
        <span>Color</span>
        <Input
          type="color"
          name="light-color"
          defaultValue={light.color}
          className="h-8 p-1"
        />
      </label>
      <label className="block space-y-1">
        <span>Intensity</span>
        <Input
          type="number"
          name="light-intensity"
          defaultValue={light.intensity}
          min="0"
          step="any"
          required
          className="h-8"
        />
      </label>
      {light.type !== "ambient" && (
        <>
          <fieldset className="space-y-1">
            <legend>{label}</legend>
            <div className="flex gap-1.5">
              {(["X", "Y", "Z"] as const).map((axis, index) => (
                <label key={axis} className="min-w-0 flex-1">
                  <span className="text-muted-foreground">{axis}</span>
                  <Input
                    aria-label={`${label} ${axis}`}
                    name={`light-vector-${axis}`}
                    className="h-8 px-1.5"
                    type="number"
                    step="any"
                    defaultValue={vector[index]}
                    required
                  />
                </label>
              ))}
            </div>
          </fieldset>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              role="switch"
              name="light-cast-shadow"
              defaultChecked={light.cast_shadow}
            />
            Cast Shadows
          </label>
        </>
      )}
    </>
  );
}
