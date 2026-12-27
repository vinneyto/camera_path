import type { GaussianCloudLoadProgress } from "@camera-path/scene-runtime/surface/model/gaussian-cloud-load-progress";
import type {
  GaussianCloudInstance,
  GaussianCloudOptions,
  GaussianRenderingBackend,
} from "@camera-path/scene-runtime/surface/model/gaussian-rendering-backend";
import type {
  GaussianCloudSource,
  ReadPublicSceneAsset,
} from "@camera-path/scene-runtime/surface/model/scene-surface-types";
import type { SceneModelSourceCache } from "./scene-model-source-cache";

interface GaussianCloudResourceEntry {
  disposed: boolean;
  controller: AbortController;
  authorization?: AbortSignal;
  modelSources?: SceneModelSourceCache;
  fileKey?: string;
  sharedUrls?: Set<{ url: string }>;
  progress: {
    value: GaussianCloudLoadProgress | null;
    listeners: Set<(progress: GaussianCloudLoadProgress) => void>;
  };
  resourceKey: string | undefined;
  name: string | undefined;
  promise: Promise<GaussianCloudInstance>;
  source: GaussianCloudSource;
  users: number;
}

export interface GaussianCloudResourceLease {
  readonly promise: Promise<GaussianCloudInstance>;
  readonly source: GaussianCloudSource;
  readonly sharedSource: boolean;
  subscribeProgress(
    listener: (progress: GaussianCloudLoadProgress) => void,
  ): () => void;
  release(): void;
}

export class GaussianCloudResourceCache {
  private readonly entries: GaussianCloudResourceEntry[] = [];

  constructor(private readonly backend: GaussianRenderingBackend) {}

  acquire(
    source: GaussianCloudSource,
    options: GaussianCloudOptions = {},
    resourceKey?: string,
    readPublicAsset?: ReadPublicSceneAsset,
    authorization?: AbortSignal,
    modelSources?: SceneModelSourceCache,
    fileKey?: string,
  ): GaussianCloudResourceLease {
    const name = options.name;
    let entry = this.entries.find(
      (candidate) =>
        !candidate.disposed &&
        candidate.authorization === authorization &&
        candidate.modelSources === modelSources &&
        candidate.fileKey === fileKey &&
        (resourceKey === undefined
          ? candidate.resourceKey === undefined &&
            candidate.name === name &&
            this.sourcesMatch(candidate.source, source)
          : candidate.resourceKey === resourceKey),
    );

    if (entry === undefined) {
      const controller = new AbortController();
      const lifetime = modelSources
        ? AbortSignal.any([controller.signal, modelSources.signal])
        : controller.signal;
      const publicFile =
        source.kind === "url"
          ? readPublicAsset?.(source.url, lifetime)
          : undefined;
      const sharedUrls =
        !publicFile && modelSources && fileKey && source.kind === "url"
          ? new Set<{ url: string }>()
          : undefined;
      const progress = {
        value: null as GaussianCloudLoadProgress | null,
        listeners: new Set<(progress: GaussianCloudLoadProgress) => void>(),
      };
      const signal = publicFile?.signal ?? lifetime;
      const createOptions: GaussianCloudOptions = {
        ...options,
        signal,
        onProgress: (update) => {
          progress.value = update;
          for (const listener of progress.listeners) listener(update);
        },
      };
      const backend = this.backend;
      async function load() {
        signal.throwIfAborted();
        if (source.kind !== "url")
          return backend.createCloud(source, createOptions);
        const transfer = new AbortController();
        const shared =
          sharedUrls && modelSources && fileKey
            ? modelSources.acquire(
                fileKey,
                source.url,
                AbortSignal.any([signal, transfer.signal]),
                createOptions.onProgress,
                () => [...sharedUrls].at(-1)?.url,
              )
            : undefined;
        try {
          // Public proposal reads must still use their discovery-scoped owner.
          // Each placement gets distinct bytes for the potentially transferring decoder.
          let buffer: ArrayBuffer;
          if (publicFile)
            buffer = await (await publicFile.promise).arrayBuffer();
          else if (shared) buffer = await shared.promise;
          else return backend.createCloud(source, createOptions);
          signal.throwIfAborted();
          const cloud = await backend.createCloud(
            {
              kind: "buffer",
              buffer,
              name: source.format
                ? `${publicFile ? "preview" : "model"}.${source.format}`
                : source.url,
            },
            createOptions,
          );
          if (signal.aborted) {
            cloud.dispose();
            signal.throwIfAborted();
          }
          publicFile?.ready();
          shared?.ready();
          return cloud;
        } finally {
          transfer.abort();
        }
      }
      const promise = load();
      entry = {
        disposed: false,
        controller,
        authorization,
        modelSources,
        fileKey,
        sharedUrls,
        progress,
        resourceKey,
        name,
        promise,
        source,
        users: 0,
      };
      this.entries.push(entry);
      const createdEntry = entry;
      const revoke = () => this.disposeEntry(createdEntry);
      modelSources?.signal.addEventListener("abort", revoke, {
        once: true,
        signal: controller.signal,
      });
      void entry.promise.catch(() => this.disposeEntry(createdEntry));
    }

    entry.users += 1;
    // The placement owner may be reused on a URL-only prop change. Present
    // the current consumer's lease without rebuilding that renderer instance.
    const urlLease =
      entry.sharedUrls && source.kind === "url"
        ? { url: source.url }
        : undefined;
    if (urlLease) entry.sharedUrls?.add(urlLease);
    let released = false;

    return {
      promise: entry.promise,
      source: entry.source,
      sharedSource: entry.sharedUrls !== undefined,
      subscribeProgress: (listener) => {
        entry.progress.listeners.add(listener);
        if (entry.progress.value) listener(entry.progress.value);
        return () => entry.progress.listeners.delete(listener);
      },
      release: () => {
        if (released) return;
        released = true;
        if (urlLease) entry.sharedUrls?.delete(urlLease);
        entry.users -= 1;

        queueMicrotask(() => {
          if (entry.users === 0) this.disposeEntry(entry);
        });
      },
    };
  }

  private disposeEntry(entry: GaussianCloudResourceEntry): void {
    if (entry.disposed) return;
    entry.disposed = true;
    entry.progress.listeners.clear();
    entry.controller.abort();
    const index = this.entries.indexOf(entry);
    if (index >= 0) this.entries.splice(index, 1);
    void entry.promise.then((cloud) => cloud.dispose()).catch(() => undefined);
  }

  private sourcesMatch(
    left: GaussianCloudSource,
    right: GaussianCloudSource,
  ): boolean {
    if (left.kind !== right.kind) return false;
    if (left.kind === "url" && right.kind === "url")
      return left.url === right.url && left.format === right.format;
    if (left.kind === "buffer" && right.kind === "buffer") {
      return left.buffer === right.buffer && left.name === right.name;
    }
    return false;
  }
}
