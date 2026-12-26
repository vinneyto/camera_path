"use client";
import { useSceneObjectActionMutation } from "@camera-path/actions";
import type { SceneObject } from "@camera-path/types/api";
import { Button, Input } from "@camera-path/ui-kit";
import { useId, useState, type FormEvent } from "react";
import { SceneLightFields } from "./scene-light-fields";

const AXES = ["X", "Y", "Z"] as const;

export function SceneObjectInspector({
  object,
  objects,
}: {
  object: SceneObject;
  objects: readonly SceneObject[];
}) {
  const mutation = useSceneObjectActionMutation();
  const parentInputId = useId();
  const [validationError, setValidationError] = useState<string | null>(null);
  const byId = new Map(objects.map((item) => [item.id, item]));
  const parents = objects.filter((item) => {
    if (item.light || item.skybox) return false;
    for (
      let ancestor: SceneObject | undefined = item;
      ancestor;
      ancestor = ancestor.parent_id ? byId.get(ancestor.parent_id) : undefined
    ) {
      if (ancestor.id === object.id) return false;
    }
    return true;
  });

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const name = String(values.get("name")).trim();
    const visible = values.has("visible");
    const common = {
      ...(name !== object.name && { name }),
      ...(visible !== object.visible && { visible }),
    };
    if (!name) {
      setValidationError("Enter a name.");
      return;
    }
    if (object.light) {
      const settings = { ...object.light };
      settings.color = String(values.get("light-color"));
      settings.intensity = Number(values.get("light-intensity"));
      const vector: [number, number, number] = [
        Number(values.get("light-vector-X")),
        Number(values.get("light-vector-Y")),
        Number(values.get("light-vector-Z")),
      ];
      if (settings.type !== "ambient")
        settings.cast_shadow = values.has("light-cast-shadow");
      if (settings.type === "directional") {
        if (!vector.some((value) => value !== 0)) {
          setValidationError("Enter a nonzero light direction.");
          return;
        }
        settings.direction = vector;
      }
      setValidationError(null);
      const changes = {
        ...common,
        ...(JSON.stringify(settings) !== JSON.stringify(object.light) && {
          light: settings,
        }),
        ...(settings.type === "point" &&
          vector.some((value, axis) => value !== object.position[axis]) && {
            ...(object.local_matrix
              ? {
                  local_matrix: [
                    ...object.local_matrix.slice(0, 12),
                    ...vector,
                    1,
                  ],
                }
              : { position: vector }),
          }),
      };
      if (Object.keys(changes).length)
        mutation.mutate({ type: "update", cloudId: object.id, changes });
      return;
    }
    const parent_id = String(values.get("parent")) || null;
    const scale: [number, number, number] = [
      Number(values.get("scale-X")),
      Number(values.get("scale-Y")),
      Number(values.get("scale-Z")),
    ];
    if (
      !object.local_matrix &&
      scale.some(
        (coordinate) => !Number.isFinite(coordinate) || coordinate <= 0,
      )
    ) {
      setValidationError("Enter a positive scale for each axis.");
      return;
    }
    setValidationError(null);
    const changes = {
      ...common,
      ...(parent_id !== object.parent_id && { parent_id }),
      ...(!object.local_matrix &&
        scale.some((coordinate, axis) => coordinate !== object.scale[axis]) && {
          scale,
        }),
    };
    if (Object.keys(changes).length)
      mutation.mutate({ type: "update", cloudId: object.id, changes });
  }

  return (
    <form className="mt-3 space-y-2 border-t pt-3" onSubmit={onSubmit}>
      <label className="block space-y-1">
        <span>Name</span>
        <Input
          name="name"
          defaultValue={object.name}
          required
          maxLength={200}
          className="h-8"
        />
      </label>
      {object.light ? (
        <SceneLightFields light={object.light} position={object.position} />
      ) : (
        <>
          <div className="space-y-1">
            <label htmlFor={parentInputId}>Parent</label>
            <select
              id={parentInputId}
              name="parent"
              defaultValue={object.parent_id ?? ""}
              className="h-8 w-full rounded-md border bg-background px-2"
            >
              <option value="">Scene root</option>
              {parents.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </div>
          {object.local_matrix ? (
            <p className="text-muted-foreground">
              Affine transform — use the viewport gizmo to move or rotate.
            </p>
          ) : (
            <fieldset className="space-y-1">
              <legend>Scale</legend>
              <div className="flex gap-1.5">
                {AXES.map((axis, index) => (
                  <label key={axis} className="min-w-0 flex-1">
                    <span className="text-muted-foreground">{axis}</span>
                    <Input
                      aria-label={`Scale ${axis}`}
                      name={`scale-${axis}`}
                      className="h-8 px-1.5"
                      type="number"
                      step="any"
                      min="0"
                      defaultValue={object.scale[index]}
                      required
                    />
                  </label>
                ))}
              </div>
            </fieldset>
          )}
        </>
      )}
      <label className="flex items-center gap-2">
        <input type="checkbox" name="visible" defaultChecked={object.visible} />{" "}
        Visible
      </label>
      <div className="flex justify-between gap-2">
        {!object.group && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={mutation.isPending}
            onClick={() =>
              mutation.mutate({ type: "remove", cloudId: object.id })
            }
          >
            Remove object
          </Button>
        )}
        <Button type="submit" size="sm" disabled={mutation.isPending}>
          Save
        </Button>
      </div>
      {(validationError || mutation.error) && (
        <p role="alert" className="text-destructive">
          {validationError ?? mutation.error?.message}
        </p>
      )}
    </form>
  );
}
