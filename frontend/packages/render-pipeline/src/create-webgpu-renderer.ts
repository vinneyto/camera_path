import type { CanvasProps } from "@react-three/fiber";
import { WebGPURenderer } from "three/webgpu";

type FunctionParameter<T> = T extends (props: infer P) => unknown ? P : never;
type CanvasGlProps = FunctionParameter<NonNullable<CanvasProps["gl"]>>;

export async function createWebGpuRenderer({ canvas }: CanvasGlProps) {
  const renderer = new WebGPURenderer({
    antialias: true,
    canvas: canvas as HTMLCanvasElement,
  });
  const onDeviceLost = renderer.onDeviceLost.bind(renderer);
  renderer.onDeviceLost = (info) => {
    renderer.domElement.dispatchEvent(new Event("camera-path-device-lost"));
    onDeviceLost(info);
  };
  await renderer.init();
  // Three can initialize a WebGL2 fallback inside a WebGPURenderer. This
  // pipeline requires real WebGPU (including the tile Gaussian backend).
  if (
    !("isWebGPUBackend" in renderer.backend) ||
    !renderer.backend.isWebGPUBackend
  ) {
    renderer.dispose();
    throw new Error(
      "WebGPU is unavailable; the editor did not switch renderers.",
    );
  }
  renderer.setClearColor(0x000000, 0);
  return renderer;
}
