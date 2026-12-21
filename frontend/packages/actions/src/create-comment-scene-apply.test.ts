import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@camera-path/api/client/orval-fetch";
import { createCommentSceneApply } from "./create-comment-scene-apply";

const pair = {
  projectId: "project",
  pinId: "pin-a",
  etag: '"7"',
  revision: 42,
  objects: [],
};
const receipt = {
  revision: 42,
  reviewed_scene_revision: 7,
  applied_scene_revision: 8,
};
type Refresh = Parameters<
  ReturnType<typeof createCommentSceneApply>["dispatch"]
>[2];

function fixture(
  send = vi.fn(async () => receipt),
  refresh = vi.fn<Refresh>(async () => "applied"),
) {
  const events: string[] = [];
  const flow = createCommentSceneApply((status) => {
    if (status) events.push(status.kind);
  });
  const access = {
    projectId: pair.projectId,
    subject: "editor",
    signal: new AbortController().signal,
    isCurrent: () => true,
  };
  flow.setEditor(access);
  return {
    access,
    send,
    refresh,
    events,
    dispatch: () => flow.dispatch(pair, send, refresh, access, () => true),
    retry: () => flow.retryRefresh(access),
  };
}

describe("explicit comment scene Apply", () => {
  it("retains the exact reviewed pair and dispatches once even when called twice", async () => {
    const { dispatch, send, refresh, events, access } = fixture();
    const first = dispatch();
    await dispatch();
    await first;
    expect(send.mock.calls).toEqual([[pair]]);
    expect(refresh.mock.calls).toEqual([[pair, receipt, access]]);
    expect(events).toEqual(["pending", "applied"]);
  });

  it("treats a stale rejection as unapplied and never repeats it", async () => {
    const { dispatch, retry, send, events } = fixture(
      vi.fn(async () => {
        throw new ApiError("stale", 409);
      }),
    );
    await dispatch();
    await retry();
    expect(send).toHaveBeenCalledTimes(1);
    expect(events).toEqual(["pending", "rejected"]);
  });

  it("retries only GET reconciliation of the captured pair after a lost response", async () => {
    const send = vi.fn(async () => {
      throw new TypeError("network response lost");
    });
    const refresh = vi
      .fn<Refresh>()
      .mockResolvedValueOnce("uncertain")
      .mockResolvedValueOnce("applied");
    const { dispatch, retry, events, access } = fixture(send, refresh);
    await dispatch();
    await dispatch();
    await retry();
    expect(send).toHaveBeenCalledTimes(1);
    expect(refresh.mock.calls).toEqual([
      [pair, undefined, access],
      [pair, undefined, access],
    ]);
    expect(events).toEqual(["pending", "uncertain", "pending", "applied"]);
  });
});
