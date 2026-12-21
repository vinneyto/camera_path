import type { WebGPURenderer } from "three/webgpu";

/** Subscribe for the mounted pipeline lifetime without replacing Three's loss handling. */
export function observeWebGpuDeviceLoss(
  renderer: WebGPURenderer,
  onLoss: () => void,
) {
  const previous = renderer.onDeviceLost;
  const notify: typeof previous = (info) => {
    onLoss();
    previous.call(renderer, info);
  };
  renderer.onDeviceLost = notify;
  return () => {
    if (renderer.onDeviceLost === notify) renderer.onDeviceLost = previous;
  };
}
