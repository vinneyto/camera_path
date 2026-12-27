import { describe, expect, it } from "vitest";
import { serializeSceneObjectUpdate } from "./serialize-scene-object-update";

describe("serializeSceneObjectUpdate", () => {
  it("preserves signed zero in the authored affine basis and ordinary JSON fields", () => {
    const local_matrix = [1, -0, 0, 0, 0.275, 1, 0, 0, 0, 0, 1, 0, -0, 4, 5, 1];
    const changes = {
      name: '"local_matrix": [unexpected]',
      visible: false,
      local_matrix,
    };
    expect(JSON.parse(serializeSceneObjectUpdate(changes))).toEqual(changes);
    expect(JSON.parse(serializeSceneObjectUpdate({ local_matrix }))).toEqual({
      local_matrix,
    });
    expect(serializeSceneObjectUpdate({ name: changes.name })).toBe(
      JSON.stringify({ name: changes.name }),
    );
  });
});
