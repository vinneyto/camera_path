import { validateReviewPanorama } from "@camera-path/api/resources/validate-review-panorama";
import type { PublicScenePreviewAsset } from "@camera-path/types/api";
import type { ScenePreviewAccess } from "./scene-preview-types";

type Transfer = {
  controller: AbortController;
  promise: Promise<Blob>;
  consumers: number;
};

type Entry = {
  authorization?: AbortController;
  state: "initial" | "failed" | "eligible" | "retry" | "exhausted";
  transfer?: Transfer;
  blob?: Blob;
  ready?: boolean;
};

// The URL is scoped to project + pin + proposal revision + asset + file.
// Keep the advertised format and ids in the identity too, not the placement.
const identity = (file: PublicScenePreviewAsset) =>
  JSON.stringify([file.download_url, file.asset_id, file.file_id, file.format]);
const unavailable = () => new Error("Public preview file is unavailable.");
const panoramaDeadlineMs = 10_000;

export class PublicPreviewFiles {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly access: ScenePreviewAccess) {
    access.signal.addEventListener("abort", () => this.entries.clear(), {
      once: true,
    });
  }

  suspend() {
    for (const [key, entry] of this.entries) this.retire(key, entry);
  }

  private retire(key: string, entry: Entry) {
    entry.authorization?.abort();
    entry.authorization = undefined;
    if (entry.state === "retry" && !entry.ready) entry.state = "exhausted";
    entry.transfer?.controller.abort();
    entry.transfer = undefined;
    entry.blob = undefined;
    if (entry.state === "initial" || entry.ready) this.entries.delete(key);
  }

  // Only a freshly confirmed discovery may admit a failed file. PNGs must be
  // validated before the fold, even when a proposal would hide the skybox.
  confirm(files: readonly PublicScenePreviewAsset[]) {
    const advertised = new Set(files.map(identity));
    for (const [key, entry] of this.entries)
      if (!advertised.has(key)) this.retire(key, entry);

    const checks: Promise<Blob>[] = [];
    for (const file of files) {
      const key = identity(file);
      const entry = this.entries.get(key) ?? { state: "initial" };
      entry.authorization ??= new AbortController();
      if (entry.state === "failed") entry.state = "eligible";
      this.entries.set(key, entry);
      if (file.format === "png" && !entry.blob && entry.state !== "exhausted")
        checks.push(this.acquire(file, this.access.signal).promise);
    }
    if (checks.length) return Promise.allSettled(checks);
  }

  blocked(files: readonly PublicScenePreviewAsset[]) {
    return files.filter((file) => {
      const entry = this.entries.get(identity(file));
      return (
        !entry?.authorization ||
        entry.state === "failed" ||
        entry.state === "exhausted" ||
        (file.format === "png" && !entry.blob)
      );
    });
  }

  authorization(file: PublicScenePreviewAsset) {
    return this.entries.get(identity(file))?.authorization?.signal;
  }

  fail(file: PublicScenePreviewAsset) {
    const entry = this.entries.get(identity(file));
    if (!entry?.authorization) return;
    // Transport failures have already been recorded. A renderer may also
    // reject the bytes (e.g. broken GLB); do not reuse that result on retry.
    if (entry.state !== "initial" && entry.state !== "retry") return;
    entry.state = entry.state === "retry" ? "exhausted" : "failed";
    entry.blob = undefined;
    entry.ready = false;
  }

  acquire(file: PublicScenePreviewAsset, consumer: AbortSignal) {
    const entry = this.entries.get(identity(file));
    const authorization = entry?.authorization;
    if (!this.access.isCurrent() || !entry || !authorization)
      return {
        promise: Promise.reject<Blob>(unavailable()),
        signal: consumer,
        ready() {},
      };
    const signal = AbortSignal.any([
      consumer,
      authorization.signal,
      this.access.signal,
    ]);
    const ready = () => {
      if (!signal.aborted && entry.blob) entry.ready = true;
    };
    if (
      signal.aborted ||
      entry.state === "failed" ||
      entry.state === "exhausted"
    )
      return {
        promise: Promise.reject<Blob>(signal.reason ?? unavailable()),
        signal,
        ready,
      };
    if (entry.blob)
      return { promise: Promise.resolve(entry.blob), signal, ready };

    if (!entry.transfer) {
      if (entry.state === "eligible") entry.state = "retry";
      const controller = new AbortController();
      const transport = AbortSignal.any([
        controller.signal,
        authorization.signal,
        this.access.signal,
      ]);
      const download =
        file.format === "png"
          ? this.downloadPanorama(file, transport, () => {
              if (transport.aborted) return;
              // Spend this attempt before aborting it. Retirement alone
              // must not be mistaken for a timeout or transport failure.
              entry.transfer = undefined;
              this.fail(file);
              controller.abort(
                new DOMException(
                  "Public preview panorama timed out.",
                  "TimeoutError",
                ),
              );
            })
          : this.download(file, transport);
      const transfer: Transfer = {
        controller,
        consumers: 0,
        promise: download.then(
          (blob) => {
            transport.throwIfAborted();
            entry.transfer = undefined;
            entry.blob = blob;
            if (file.format === "png") entry.ready = true;
            return blob;
          },
          (error: unknown) => {
            if (!transport.aborted) {
              entry.transfer = undefined;
              this.fail(file);
            }
            throw error;
          },
        ),
      };
      entry.transfer = transfer;
    }

    const transfer = entry.transfer;
    transfer.consumers++;
    const promise = new Promise<Blob>((resolve, reject) => {
      const finish = () => {
        signal.removeEventListener("abort", abort);
        transfer.consumers--;
      };
      const abort = () => {
        finish();
        reject(signal.reason);
        // Sibling owners and same-turn React remounts may still use this GET.
        queueMicrotask(() => {
          if (transfer.consumers || entry.transfer !== transfer) return;
          entry.transfer = undefined;
          if (entry.state === "retry") entry.state = "exhausted";
          transfer.controller.abort();
        });
      };
      signal.addEventListener("abort", abort, { once: true });
      void transfer.promise.then(
        (blob) => {
          if (signal.aborted) return;
          finish();
          resolve(blob);
        },
        (error: unknown) => {
          if (signal.aborted) return;
          finish();
          reject(error);
        },
      );
    });
    return { promise, signal, ready };
  }

  private downloadPanorama(
    file: PublicScenePreviewAsset,
    signal: AbortSignal,
    expire: () => void,
  ) {
    // One deadline per shared attempt, not per discovery waiter. Race the
    // whole download and validation: a browser decode need not honor abort.
    const canceled = Promise.withResolvers<never>();
    const abort = () => canceled.reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(expire, panoramaDeadlineMs);
    return Promise.race([
      this.download(file, signal),
      canceled.promise,
    ]).finally(() => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    });
  }

  private async download(file: PublicScenePreviewAsset, signal: AbortSignal) {
    const response = await fetch(file.download_url, {
      credentials: "omit",
      cache: "no-store",
      signal,
    });
    if (!response.ok) throw unavailable();
    signal.throwIfAborted();
    const blob = await response.blob();
    signal.throwIfAborted();
    if (file.format !== "png") return blob;
    if (blob.size > 20 * 1024 * 1024) throw unavailable();
    await validateReviewPanorama(await blob.arrayBuffer(), signal);
    return blob.slice(0, blob.size, "image/png");
  }
}
