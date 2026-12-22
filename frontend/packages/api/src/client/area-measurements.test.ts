import { afterEach, expect, it, vi } from "vitest";

import {
  createAreaMeasurement,
  getAreaMeasurement,
  listAreaMeasurements,
  updateAreaMeasurement,
} from "@camera-path/api/client/generated/client";
import {
  forgetProjectRevision,
  getProjectRevision,
} from "@camera-path/api/client/orval-fetch";
import type { AreaMeasurement } from "@camera-path/types/api";

const projectId = "area-client-test";
const path = `/api/v1/projects/${projectId}/area-measurements`;
const geometry = {
  vertices: [
    [1, 2, 3],
    [4, 2, 3],
    [4, 5, 7],
    [1, 5, 7],
  ],
} satisfies Parameters<typeof createAreaMeasurement>[1];
const saved: AreaMeasurement = {
  ...geometry,
  id: "area-id",
  project_id: projectId,
  tint: null,
  triangles: [
    [0, 1, 2],
    [0, 2, 3],
  ],
  area_m2: 15,
  anchor: [3, 3, 13 / 3],
};

function reply(data: unknown, revision: number, status = 200) {
  return Response.json(data, { status, headers: { ETag: `"${revision}"` } });
}

afterEach(() => {
  forgetProjectRevision(projectId);
  vi.unstubAllGlobals();
});

it("keeps failed mutations and delayed reads from replacing the current area revision", async () => {
  const tinted = { ...saved, tint: "#11aa22" };
  const fetcher = vi
    .fn<(url: string, options: RequestInit) => Promise<Response>>()
    .mockResolvedValueOnce(reply([], 3))
    .mockResolvedValueOnce(reply(saved, 4, 201))
    .mockResolvedValueOnce(
      reply({ code: "revision_conflict", detail: "stale" }, 5, 409),
    )
    .mockResolvedValueOnce(reply(tinted, 5))
    .mockResolvedValueOnce(reply([saved], 4))
    .mockResolvedValueOnce(reply([tinted], 5));
  vi.stubGlobal("fetch", fetcher);

  await expect(createAreaMeasurement(projectId, geometry)).rejects.toThrow(
    "Project revision is unavailable",
  );
  expect(fetcher).not.toHaveBeenCalled();
  expect((await listAreaMeasurements(projectId)).data).toEqual([]);
  expect((await createAreaMeasurement(projectId, geometry)).data).toEqual(
    saved,
  );
  await expect(
    updateAreaMeasurement(projectId, saved.id, { tint: null }),
  ).rejects.toMatchObject({ status: 409 });
  expect(getProjectRevision(projectId)).toBe(4);
  expect((await getAreaMeasurement(projectId, saved.id)).data).toEqual(tinted);
  expect((await listAreaMeasurements(projectId)).data).toEqual([tinted]);
  expect(getProjectRevision(projectId)).toBe(5);

  const item = `${path}/${saved.id}`;
  expect(
    fetcher.mock.calls.map(([url, opts]) => [
      url,
      opts.method,
      new Headers(opts.headers).get("If-Match"),
      opts.body ? JSON.parse(String(opts.body)) : null,
    ]),
  ).toEqual([
    [path, "GET", null, null],
    [path, "POST", '"3"', geometry],
    [item, "PATCH", '"4"', { tint: null }],
    [item, "GET", null, null],
    [path, "GET", null, null],
    [path, "GET", null, null],
  ]);
});
