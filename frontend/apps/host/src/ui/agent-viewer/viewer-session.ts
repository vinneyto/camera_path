import type { SceneSurfaceReady } from "@camera-path/scene-runtime/surface";
import type {
  AgentViewerApi,
  ViewerCamera,
  ViewerFrame,
  ViewerStatus,
  ViewerViewport,
} from "./agent-viewer-api";
import { validateViewerCamera } from "./validate-viewer-camera";
import { validateViewerViewport } from "./validate-viewer-viewport";

type RenderRequest = {
  camera: ViewerCamera | null;
  viewport: ViewerViewport;
  capture: boolean;
};
type RenderResult = ViewerFrame & { png: string };
const TIMEOUT = 60_000;

/** One transient scene snapshot and one serial render queue, independent of editor state. */
export class ViewerSession implements AgentViewerApi {
  private status: ViewerStatus = {
    state: "loading",
    renderer: null,
    revision: null,
    error: null,
  };
  private expected: Set<string> | null = null;
  private loaded = new Set<string>();
  private render: ((request: RenderRequest) => Promise<RenderResult>) | null =
    null;
  private camera: ViewerCamera | null = null;
  private viewport: ViewerViewport | null = null;
  private command = 0;
  private queue: Promise<unknown> = Promise.resolve();
  readonly bounds = new Map<string, SceneSurfaceReady["bounds"]>();

  getStatus = () => ({ ...this.status });
  setRevision = (revision: number) => {
    this.status.revision = revision;
  };
  fail = (error: unknown) => {
    this.status.state = "error";
    this.status.error ??=
      error instanceof Error ? error.message : String(error);
  };
  expectAssets = (ids: string[]) => {
    this.expected = new Set(ids);
  };
  assetReady = (id: string, bounds?: SceneSurfaceReady["bounds"]) => {
    if (bounds) this.bounds.set(id, bounds);
    this.loaded.add(id);
  };
  assetLoading = (id: string) => {
    this.loaded.delete(id);
    this.bounds.delete(id);
    if (!this.status.error) this.status.state = "loading";
  };
  assetError = (id: string, error: Error) =>
    this.fail(
      new Error(
        `Asset ${id}: ${error.message.replace(/https?:\/\/[^\s]+/g, "[asset URL]")}`,
      ),
    );
  connect = (render: (request: RenderRequest) => Promise<RenderResult>) => {
    this.render = render;
    this.status.renderer = "webgl";
    return () => {
      if (this.render === render) this.render = null;
    };
  };

  setCamera = (value: ViewerCamera) => {
    this.camera = validateViewerCamera(value);
    this.command++;
    if (!this.status.error) this.status.state = "loading";
  };
  setViewport = (value: ViewerViewport) => {
    this.viewport = validateViewerViewport(value);
    this.command++;
    if (!this.status.error) this.status.state = "loading";
  };

  ready = () => this.waitForFrame();
  waitForFrame = async (): Promise<ViewerFrame> => {
    const { renderer, revision, sceneView } = await this.request(false);
    return { renderer, revision, sceneView };
  };
  capture = () => this.request(true);

  private request(capture: boolean): Promise<RenderResult> {
    const command = this.command;
    const camera = this.camera;
    const viewport =
      this.viewport ??
      validateViewerViewport({
        cssWidth: window.innerWidth,
        cssHeight: window.innerHeight,
        rasterWidth: window.innerWidth,
        rasterHeight: window.innerHeight,
      });
    const run = async () => {
      const deadline = performance.now() + TIMEOUT;
      const check = () => {
        if (this.status.error) throw new Error(this.status.error);
        if (command !== this.command)
          throw new Error(
            "Viewer request superseded by a new camera or viewport.",
          );
        if (performance.now() >= deadline) {
          this.fail(
            new Error(
              "Timed out waiting for scene assets or a rendered frame.",
            ),
          );
          throw new Error(this.status.error!);
        }
      };
      while (
        !this.render ||
        this.status.revision === null ||
        !this.expected ||
        [...this.expected].some((id) => !this.loaded.has(id))
      ) {
        check();
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      // Allow the final asset's React commit (including light/shadow bounds) to settle.
      await new Promise((resolve) => setTimeout(resolve, 0));
      check();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let result: RenderResult;
      try {
        result = await Promise.race([
          this.render({ camera, viewport, capture }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("Timed out rendering scene.")),
              Math.max(0, deadline - performance.now()),
            );
          }),
        ]);
      } catch (error) {
        // Even a superseded request may leave the renderer sorting asynchronously.
        // Do not run another frame on a failed or timed-out renderer.
        this.fail(error);
        throw error;
      } finally {
        clearTimeout(timer);
      }
      check();
      this.status.state = "ready";
      return result;
    };
    const result = this.queue.then(run);
    this.queue = result.catch(() => undefined);
    return result;
  }
}
