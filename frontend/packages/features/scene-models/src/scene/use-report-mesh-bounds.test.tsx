// @vitest-environment happy-dom
import type { SceneSurfaceBounds } from "@camera-path/scene-runtime/surface";
import { cleanup, render } from "@testing-library/react";
import { useLayoutEffect, useMemo } from "react";
import { Matrix4 } from "three";
import { afterEach, expect, it } from "vitest";
import { useReportMeshBounds } from "./use-report-mesh-bounds";

const localBounds: SceneSurfaceBounds = {
  center: [0, 0, 0],
  min: [-1, -1, -1],
  max: [1, 1, 1],
  radius: 1,
};

afterEach(cleanup);

function Mesh({
  x,
  stamp,
  beforeFrame,
  hasBounds = true,
  events,
}: {
  x: number;
  stamp: object;
  beforeFrame: boolean;
  hasBounds?: boolean;
  events: string[];
}) {
  const worldMatrix = useMemo(
    () => new Matrix4().makeTranslation(x, 0, 0),
    [x],
  );
  useReportMeshBounds(hasBounds ? localBounds : null, {
    id: "mesh",
    worldMatrix,
    effectiveVisible: true,
    boundsSource: stamp,
    meshBoundsBeforeFrame: beforeFrame,
    onReady: ({ bounds }) => events.push(`bounds: ${bounds.center[0]}`),
  });
  useLayoutEffect(() => {
    events.push(`committed: ${x}`);
  }, [events, x]);
  return null;
}

it("reports retained mesh bounds in the commit of either comparison side", () => {
  const events: string[] = [];
  const { rerender } = render(
    <Mesh x={20} stamp={{}} beforeFrame events={events} />,
  );
  rerender(<Mesh x={22} stamp={{}} beforeFrame events={events} />);
  rerender(<Mesh x={20} stamp={{}} beforeFrame events={events} />);
  expect(events).toEqual([
    "bounds: 20",
    "committed: 20",
    "bounds: 22",
    "committed: 22",
    "bounds: 20",
    "committed: 20",
  ]);
});

it("keeps non-comparison reports passive and does not report an unready mesh", () => {
  const events: string[] = [];
  const { rerender } = render(
    <Mesh x={20} stamp={{}} beforeFrame={false} events={events} />,
  );
  rerender(
    <Mesh x={22} stamp={{}} beforeFrame hasBounds={false} events={events} />,
  );
  expect(events).toEqual(["committed: 20", "bounds: 20", "committed: 22"]);
});

it("reports a move, a new presentation, and a replacement asset owner independently", () => {
  const events: string[] = [];
  const stamp = {};
  const replacement = {};
  const { rerender } = render(
    <Mesh key="asset-v1" x={20} stamp={stamp} beforeFrame events={events} />,
  );
  rerender(
    <Mesh key="asset-v1" x={22} stamp={stamp} beforeFrame events={events} />,
  );
  rerender(
    <Mesh
      key="asset-v1"
      x={22}
      stamp={replacement}
      beforeFrame
      events={events}
    />,
  );
  rerender(
    <Mesh
      key="asset-v2"
      x={22}
      stamp={replacement}
      beforeFrame
      events={events}
    />,
  );
  expect(events).toEqual([
    "bounds: 20",
    "committed: 20",
    "bounds: 22",
    "committed: 22",
    "bounds: 22",
    "bounds: 22",
    "committed: 22",
  ]);
});
