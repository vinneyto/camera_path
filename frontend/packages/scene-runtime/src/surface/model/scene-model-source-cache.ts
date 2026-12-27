import { downloadSceneFile } from "./download-scene-file";
import type { GaussianCloudLoadProgress } from "./gaussian-cloud-load-progress";

type ProgressListener = (progress: GaussianCloudLoadProgress) => void;
type Entry = {
  controller: AbortController;
  promise: Promise<ArrayBuffer>;
  users: number;
  bytes?: number;
  validated: boolean;
  progress?: GaussianCloudLoadProgress;
  listeners: Set<ProgressListener>;
  expires?: ReturnType<typeof setTimeout>;
};

interface Retention {
  maxIdleBytes: number;
  maxIdleEntries: number;
  idleMs: number;
}

const DEFAULT_RETENTION: Retention = {
  maxIdleBytes: 64 * 1024 ** 2,
  maxIdleEntries: 8,
  idleMs: 60_000,
};
let nextScope = 0;

/** A viewport's authorized, immutable source bytes. Never owns a scene object. */
export class SceneModelSourceCache {
  private readonly lifetime = new AbortController();
  private readonly entries = new Map<string, Entry>();
  // Inactivity order, not file creation or download order.
  private readonly idle = new Map<string, Entry>();
  private idleBytes = 0;
  readonly id = ++nextScope;
  readonly signal = this.lifetime.signal;

  constructor(private readonly retention = DEFAULT_RETENTION) {}

  acquire(
    key: string,
    url: string,
    consumer: AbortSignal,
    progress?: ProgressListener,
  ) {
    const signal = AbortSignal.any([consumer, this.signal]);
    if (signal.aborted)
      return {
        promise: Promise.reject<ArrayBuffer>(signal.reason),
        ready() {},
      };
    const entry = this.entries.get(key) ?? this.start(key, url);
    this.unidle(key, entry);
    entry.users++;
    // Use a distinct subscription even when two callers pass the same callback.
    const notify: ProgressListener | undefined =
      progress && ((update) => progress(update));
    const promise = new Promise<ArrayBuffer>((resolve, reject) => {
      const abort = () => {
        if (notify) entry.listeners.delete(notify);
        reject(signal.reason);
        entry.users--;
        // An immediate remount can join an existing transfer.
        if (entry.bytes !== undefined) this.retainOrRemove(key, entry);
        else queueMicrotask(() => this.retainOrRemove(key, entry));
      };
      signal.addEventListener("abort", abort, { once: true });
      if (notify) {
        entry.listeners.add(notify);
        if (entry.progress) notify(entry.progress);
      }
      void entry.promise.then((bytes) => {
        if (signal.aborted) return;
        // Splat workers may transfer the buffer, and GLTFLoader can expose
        // typed-array views. No decoder gets the cache's backing storage.
        try {
          resolve(bytes.slice(0));
        } catch (error) {
          reject(error);
        }
      }, reject);
    });
    return {
      promise,
      ready() {
        if (!signal.aborted) entry.validated = true;
      },
    };
  }

  dispose() {
    this.lifetime.abort();
    for (const [key, entry] of this.entries) this.remove(key, entry);
  }

  private start(key: string, url: string) {
    const controller = new AbortController();
    const entry: Entry = {
      controller,
      users: 0,
      validated: false,
      listeners: new Set(),
      promise: downloadSceneFile(
        url,
        controller.signal,
        (progress) => {
          entry.progress = progress;
          for (const notify of entry.listeners) notify(progress);
        },
        (response) => `Could not download the model (${response.status})`,
      )
        .then((bytes) => {
          controller.signal.throwIfAborted();
          entry.bytes = bytes.byteLength;
          return bytes;
        })
        .catch((error: unknown) => {
          this.remove(key, entry);
          throw error;
        }),
    };
    this.entries.set(key, entry);
    return entry;
  }

  private retainOrRemove(key: string, entry: Entry) {
    if (entry.users || this.entries.get(key) !== entry || this.idle.has(key))
      return;
    if (
      !entry.validated ||
      entry.bytes === undefined ||
      entry.bytes > this.retention.maxIdleBytes
    ) {
      this.remove(key, entry);
      return;
    }
    this.idle.set(key, entry);
    this.idleBytes += entry.bytes;
    entry.expires = setTimeout(
      () => this.remove(key, entry),
      this.retention.idleMs,
    );
    for (const [oldKey, old] of this.idle) {
      if (
        this.idleBytes <= this.retention.maxIdleBytes &&
        this.idle.size <= this.retention.maxIdleEntries
      )
        break;
      this.remove(oldKey, old);
    }
  }

  private unidle(key: string, entry: Entry) {
    if (this.idle.get(key) !== entry) return;
    this.idle.delete(key);
    this.idleBytes -= entry.bytes ?? 0;
    clearTimeout(entry.expires);
    entry.expires = undefined;
  }

  private remove(key: string, entry: Entry) {
    if (this.entries.get(key) !== entry) return;
    this.unidle(key, entry);
    this.entries.delete(key);
    entry.listeners.clear();
    entry.controller.abort();
  }
}
