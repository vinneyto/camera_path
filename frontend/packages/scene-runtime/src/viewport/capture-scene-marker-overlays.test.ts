// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { captureSceneMarkerOverlays } from "./capture-scene-marker-overlays";
import { encodeSceneAnnotation } from "./encode-scene-annotation";

function setRect(
  node: Element,
  x: number,
  y: number,
  width: number,
  height: number,
) {
  const rect = new DOMRect(x, y, width, height);
  vi.spyOn(node, "getBoundingClientRect").mockReturnValue(rect);
  vi.spyOn(node, "getClientRects").mockReturnValue([
    rect,
  ] as unknown as DOMRectList);
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

it("captures all visible comment and anchor HTML at normalized projected positions, not hidden markers or controls", () => {
  const viewport = document.body.appendChild(document.createElement("div"));
  const scope = viewport.appendChild(document.createElement("div"));
  scope.dataset.sceneInputSurface = "";
  scope.innerHTML = `
    <canvas></canvas>
    <div style="z-index:100"><button data-scene-marker aria-expanded="true" id="a"><span>A</span></button></div>
    <div data-scene-marker id="anchor"><span>Anchor label</span><button aria-label="Anchor">hit</button></div>
    <div data-scene-marker id="hidden" style="visibility:hidden">Hidden</div>
    <div data-scene-marker id="outside">Outside</div>
    <button id="control">Control</button>`;
  const desktopLayer = viewport.appendChild(document.createElement("div"));
  desktopLayer.dataset.desktopMarkerLayer = "";
  desktopLayer.innerHTML = `<div style="z-index:200"><button data-scene-marker id="b"><span>B</span></button></div>`;
  const canvas = scope.querySelector("canvas")!;
  setRect(canvas, 100, 50, 400, 200);
  const marker = (id: string) => viewport.querySelector<HTMLElement>("#" + id)!;
  setRect(marker("a"), 178, 78, 44, 44);
  setRect(marker("b"), 378, 128, 44, 44);
  setRect(marker("anchor"), 300, 150, 0, 0);
  setRect(marker("anchor").querySelector("span")!, 285, 125, 30, 20);
  setRect(marker("hidden"), 100, 100, 20, 20);
  setRect(marker("outside"), 550, 100, 44, 44);
  for (const id of ["a", "b", "anchor", "outside"]) {
    marker(id).style.visibility = "visible";
    // Happy DOM does not implement browser layout visibility.
    Object.defineProperty(marker(id), "checkVisibility", { value: () => true });
  }
  const overlays = captureSceneMarkerOverlays(canvas);
  expect(overlays.map(({ element }) => element.textContent)).toEqual([
    "Anchor label",
    "A",
    "B",
  ]);
  expect(overlays.map(({ x, y }) => [x, y])).toEqual([
    [0.5, 0.5],
    [0.25, 0.25],
    [0.75, 0.5],
  ]);
  expect(overlays[1].element.tagName).toBe("DIV");
  expect(overlays[1].element.getAttribute("aria-expanded")).toBe("true");
  for (const { element } of overlays) {
    expect(element.id).toBe("");
    expect(element.querySelector("button")).toBeNull();
  }
  expect(marker("a").tagName).toBe("BUTTON");
});

it("encodes only the pixels and replay metadata, never marker DOM", () => {
  const pixels = document.createElement("canvas");
  const marker = document.createElement("div");
  marker.textContent = "Not in the PNG";
  const drawImage = vi.fn();
  const noop = () => undefined;
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    function (this: HTMLCanvasElement) {
      return {
        canvas: this,
        drawImage,
        save: noop,
        restore: noop,
        setTransform: noop,
        beginPath: noop,
        moveTo: noop,
        lineTo: noop,
        stroke: noop,
      } as unknown as CanvasRenderingContext2D;
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
    "data:image/png;base64,AAAA",
  );
  const matrix = Array.from({ length: 16 }, (_, i) => Number(i % 5 === 0));
  const result = encodeSceneAnnotation(
    {
      pixels,
      css_width: 300,
      css_height: 150,
      view_matrix: matrix,
      projection_matrix: matrix,
      ndc_depth: "minus_one_to_one",
      markerOverlays: [{ x: 0.5, y: 0.5, element: marker }],
    },
    [
      {
        color: "#ff3e86",
        width_css_px: 4,
        points: [
          [0.1, 0.5],
          [0.9, 0.5],
        ],
      },
    ],
  );
  expect(drawImage).toHaveBeenCalledExactlyOnceWith(pixels, 0, 0, 300, 150);
  expect(result).not.toHaveProperty("markerOverlays");
  expect(result.view_matrix).toEqual(matrix);
  expect(result.projection_matrix).toEqual(matrix);
  expect(result.png_base64).toBe("AAAA");
});
