import { expect, it } from "vitest";
import { sampleMeshGroupFadeIn } from "./sample-mesh-group-fade-in";

it("reaches full opacity at the decimal clock endpoint", () => {
  const track = {
    kind: "fade_in",
    target: { kind: "placement", id: "mesh" },
    start_seconds: 0.1,
    duration_seconds: 0.2,
  } as const;
  expect(sampleMeshGroupFadeIn(track, 0.3, 0.3)?.value).toBe(1);
  expect(sampleMeshGroupFadeIn(track, 0.3, 0.2999)).toBeUndefined();
});
