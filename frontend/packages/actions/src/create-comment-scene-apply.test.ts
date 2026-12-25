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
  it("keeps an unresolved version fenced without blocking other Apply targets", async () => {
    const flow = createCommentSceneApply(vi.fn());
    const access = {
      projectId: pair.projectId,
      subject: "editor",
      signal: new AbortController().signal,
      isCurrent: () => true,
    };
    flow.setEditor(access);
    const version = { ...pair, versionId: "v1", reviewToken: "reviewed-v1" };
    const send = vi.fn(async () => ({
      version_id: "v1",
      applied_scene_revision: 8,
    }));
    const read = vi.fn(async () => "uncertain" as const);
    await flow.dispatchVersion(version, send, read, access, () => true);
    await flow.dispatchVersion(
      { ...version, etag: '"9"' },
      send,
      read,
      access,
      () => true,
    );
    const manual = vi.fn(async () => receipt);
    await flow.dispatch(
      pair,
      manual,
      async () => "applied",
      access,
      () => true,
    );
    const other = { ...version, versionId: "v2", reviewToken: "reviewed-v2" };
    const sendOther = vi.fn(async () => ({
      version_id: "v2",
      applied_scene_revision: 9,
    }));
    await flow.dispatchVersion(
      other,
      sendOther,
      async () => "applied",
      access,
      () => true,
    );
    expect(manual).toHaveBeenCalledExactlyOnceWith(pair);
    expect(sendOther).toHaveBeenCalledExactlyOnceWith(other);
    expect(send).toHaveBeenCalledExactlyOnceWith(version);
  });
  it("reconciles an exact version after an ambiguous 503 without replaying it", async () => {
    const notices: string[] = [];
    let recoveries: readonly {
      pinId: string;
      versionId: string;
      acknowledged: boolean;
      refreshing: boolean;
    }[] = [];
    const flow = createCommentSceneApply(
      (notice) => {
        if (notice) notices.push(`${notice.kind}:${notice.versionId}`);
      },
      (entries) => {
        recoveries = entries;
      },
    );
    const access = {
      projectId: pair.projectId,
      subject: "editor",
      signal: new AbortController().signal,
      isCurrent: () => true,
    };
    flow.setEditor(access);
    const reviewed = { ...pair, versionId: "v1", reviewToken: "reviewed-v1" };
    const send = vi.fn(async () => {
      throw new ApiError("response unavailable", 503);
    });
    const read = vi
      .fn<Parameters<typeof flow.dispatchVersion>[2]>()
      .mockResolvedValueOnce("uncertain")
      .mockResolvedValueOnce("applied");
    await flow.dispatchVersion(reviewed, send, read, access, () => true);
    expect(recoveries).toEqual([
      {
        pinId: reviewed.pinId,
        versionId: reviewed.versionId,
        acknowledged: false,
        refreshing: false,
      },
    ]);
    await flow.retryRefresh(access, { ...reviewed, pinId: "another-pin" });
    expect(read).toHaveBeenCalledTimes(1);
    await flow.retryRefresh(access, reviewed);
    expect(send.mock.calls).toEqual([[reviewed]]);
    expect(read.mock.calls).toEqual([
      [reviewed, undefined, access],
      [reviewed, undefined, access],
    ]);
    expect(notices).toEqual(["pending:v1", "applied:v1"]);
    expect(recoveries).toEqual([]);
  });
  it("retains acknowledged readback only for its owner and ignores the retired session's read", async () => {
    const notice = vi.fn();
    const recovery = vi.fn();
    const flow = createCommentSceneApply(notice, recovery);
    const session = new AbortController();
    const access = {
      projectId: pair.projectId,
      subject: "editor",
      signal: session.signal,
      isCurrent: () => !session.signal.aborted,
    };
    const restored = {
      ...access,
      sessionId: "fresh",
      signal: new AbortController().signal,
      isCurrent: () => true,
    };
    const target = { ...pair, versionId: "version", reviewToken: "review" };
    const acknowledged = {
      version_id: target.versionId,
      applied_scene_revision: 8,
    };
    const send = vi.fn(async () => acknowledged);
    const held = Promise.withResolvers<"applied">();
    const read = vi
      .fn<Parameters<typeof flow.dispatchVersion>[2]>()
      .mockResolvedValueOnce("uncertain")
      .mockReturnValueOnce(held.promise)
      .mockResolvedValueOnce("applied");
    flow.setEditor(access);
    await flow.dispatchVersion(target, send, read, access, () => true);
    expect(recovery).toHaveBeenLastCalledWith([
      {
        pinId: target.pinId,
        versionId: target.versionId,
        acknowledged: true,
        refreshing: false,
      },
    ]);
    const retry = flow.retryRefresh(access, target);
    session.abort();
    flow.setEditor(undefined);
    expect(recovery).toHaveBeenLastCalledWith([]);
    held.resolve("applied");
    await retry;
    expect(notice).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: "applied" }),
    );
    flow.setEditor(restored);
    expect(flow.hasUnresolvedVersion(target)).toBe(true);
    await flow.retryRefresh(restored, target);
    expect(read).toHaveBeenLastCalledWith(target, acknowledged, restored);
    expect(flow.hasUnresolvedVersion(target)).toBe(false);
    expect(send).toHaveBeenCalledExactlyOnceWith(target);
  });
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
