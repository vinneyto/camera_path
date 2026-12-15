"use client";
import { useSceneObjectActionMutation } from "@camera-path/actions";
import type { SceneObjectCreate } from "@camera-path/types/api";
import { Button } from "@camera-path/ui-kit";
import type { FormEvent } from "react";

type Light = NonNullable<SceneObjectCreate["light"]>;
const DEFAULTS = {
  ambient: { type: "ambient", color: "#ffffff", intensity: 0.8 },
  point: { type: "point", color: "#ffffff", intensity: 25, cast_shadow: false },
  directional: {
    type: "directional",
    color: "#ffffff",
    intensity: 1.7,
    direction: [-5, -8, -4],
    cast_shadow: false,
  },
} satisfies Record<Light["type"], Light>;

export function AddSceneLightForm() {
  const mutation = useSceneObjectActionMutation();
  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const type = new FormData(event.currentTarget).get("light-type");
    if (type === "ambient" || type === "point" || type === "directional")
      mutation.mutate({ type: "add-light", light: DEFAULTS[type] });
  }
  return (
    <form className="mb-2 space-y-1" onSubmit={onSubmit}>
      <div className="flex gap-2">
        <select
          aria-label="Light type"
          name="light-type"
          className="h-8 min-w-0 flex-1 rounded-md border bg-background px-2"
          disabled={mutation.isPending}
        >
          <option value="ambient">Ambient light</option>
          <option value="point">Point light</option>
          <option value="directional">Directional light</option>
        </select>
        <Button size="sm" type="submit" disabled={mutation.isPending}>
          Add light
        </Button>
      </div>
      {mutation.error && (
        <p role="alert" className="text-destructive">
          {mutation.error.message}
        </p>
      )}
    </form>
  );
}
