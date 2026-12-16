export function getPointSheetViewport() {
  const viewport = window.visualViewport;
  const { clientWidth, clientHeight } = document.documentElement;
  const top = viewport?.offsetTop ?? 0;
  const left = viewport?.offsetLeft ?? 0;
  const width = viewport?.width ?? clientWidth;
  const height = viewport?.height ?? clientHeight;
  return {
    left,
    top,
    width,
    height,
    dockBottom: Math.min(clientHeight, top + height),
  };
}
