// @vitest-environment happy-dom
import type { SceneObject } from "@camera-path/types/api";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SceneObjectInspector } from "./scene-object-inspector";

const { mutate } = vi.hoisted(() => ({ mutate: vi.fn() }));
vi.mock("@camera-path/actions", () => ({
  useSceneObjectActionMutation: () => ({ mutate }),
}));

const object: SceneObject = {
  id: "light-id",
  name: "My light",
  project_id: "project-id",
  position: [1, 2, 3],
  quaternion: [0, 0, 0, 1],
  scale: [1, 1, 1],
  visible: true,
  parent_id: null,
  library_asset_id: null,
  library_asset_file_id: null,
  format: null,
  download_url: null,
  sort_order: 0,
};

afterEach(() => {
  cleanup();
  mutate.mockClear();
});

it("offers color and intensity but not geometry or shadow controls for ambient lights", () => {
  render(
    <SceneObjectInspector
      object={{
        ...object,
        light: { type: "ambient", color: "#ffffff", intensity: 1 },
      }}
      objects={[]}
    />,
  );
  expect(screen.getByLabelText("Color")).toBeTruthy();
  expect(screen.getByLabelText("Intensity")).toBeTruthy();
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.queryByLabelText("Parent")).toBeNull();
  expect(screen.queryByLabelText("Scale X")).toBeNull();
});

it("saves point position and clears the shadow flag without changing illumination", () => {
  const light = {
    type: "point",
    color: "#ff8800",
    intensity: 7,
    cast_shadow: true,
  } as const;
  render(<SceneObjectInspector object={{ ...object, light }} objects={[]} />);
  fireEvent.change(screen.getByLabelText("Position Y"), {
    target: { value: "5" },
  });
  fireEvent.click(screen.getByRole("switch", { name: "Cast Shadows" }));
  fireEvent.submit(
    screen.getByRole("button", { name: "Save" }).closest("form")!,
  );
  expect(mutate).toHaveBeenCalledWith({
    type: "update",
    cloudId: object.id,
    changes: { light: { ...light, cast_shadow: false }, position: [1, 5, 3] },
  });
});

it("rejects a zero directional vector without writing the project", () => {
  render(
    <SceneObjectInspector
      object={{
        ...object,
        light: {
          type: "directional",
          color: "#ffffff",
          intensity: 1,
          cast_shadow: false,
          direction: [0, -1, 0],
        },
      }}
      objects={[]}
    />,
  );
  fireEvent.change(screen.getByLabelText("Direction Y"), {
    target: { value: "0" },
  });
  fireEvent.submit(
    screen.getByRole("button", { name: "Save" }).closest("form")!,
  );
  expect(screen.getByRole("alert").textContent).toContain("nonzero");
  expect(mutate).not.toHaveBeenCalled();
});
