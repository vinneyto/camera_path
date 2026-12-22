import { afterEach, expect, it, vi } from "vitest";

import {
  createDistanceMeasurement,
  deleteDistanceMeasurement,
  getDistanceMeasurement,
  listDistanceMeasurements,
  updateDistanceMeasurement,
} from "@camera-path/api/client/generated/client";
import {
  forgetProjectRevision,
  getProjectRevision,
} from "@camera-path/api/client/orval-fetch";
import type { DistanceMeasurement } from "@camera-path/types/api";

const projectId = "measurement-client-test";
const collection = `/api/v1/projects/${projectId}/distance-measurements`;
const geometry = { start: [1, 2, 3], end: [1, 5, 7] } satisfies Parameters<
  typeof createDistanceMeasurement
>[1];
const measurement: DistanceMeasurement = {
  ...geometry,
  id: "measurement-id",
  project_id: projectId,
  tint: null,
  distance_m: 5,
  midpoint: [1, 3.5, 5],
};

function reply(data: unknown, revision: number, status = 200) {
  return Response.json(data, { status, headers: { ETag: `"${revision}"` } });
}

afterEach(() => {
  forgetProjectRevision(projectId);
  vi.unstubAllGlobals();
});

it("runs generated distance operations with the standard project revision transport", async () => {
  const tinted = { ...measurement, tint: "#11aa22" };
  const fetcher = vi
    .fn<(url: string, options: RequestInit) => Promise<Response>>()
    .mockResolvedValueOnce(reply([], 3))
    .mockResolvedValueOnce(reply(measurement, 4, 201))
    .mockResolvedValueOnce(reply(measurement, 4))
    .mockResolvedValueOnce(reply(tinted, 5))
    .mockResolvedValueOnce(
      new Response(null, { status: 204, headers: { ETag: '"6"' } }),
    );
  vi.stubGlobal("fetch", fetcher);

  await expect(createDistanceMeasurement(projectId, geometry)).rejects.toThrow(
    "Project revision is unavailable",
  );
  expect(fetcher).not.toHaveBeenCalled();
  expect((await listDistanceMeasurements(projectId)).data).toEqual([]);
  expect((await createDistanceMeasurement(projectId, geometry)).data).toEqual(
    measurement,
  );
  expect(
    (await getDistanceMeasurement(projectId, measurement.id)).data,
  ).toEqual(measurement);
  expect(
    (
      await updateDistanceMeasurement(projectId, measurement.id, {
        tint: tinted.tint,
      })
    ).data,
  ).toEqual(tinted);
  expect(
    (await deleteDistanceMeasurement(projectId, measurement.id)).status,
  ).toBe(204);
  expect(getProjectRevision(projectId)).toBe(6);

  const target = `${collection}/${measurement.id}`;
  expect(
    fetcher.mock.calls.map(([url, opts]) => [
      url,
      opts.method,
      new Headers(opts.headers).get("If-Match"),
      opts.body ? JSON.parse(String(opts.body)) : null,
    ]),
  ).toEqual([
    [collection, "GET", null, null],
    [collection, "POST", '"3"', geometry],
    [target, "GET", null, null],
    [target, "PATCH", '"4"', { tint: tinted.tint }],
    [target, "DELETE", '"5"', null],
  ]);
});
