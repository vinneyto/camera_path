import {
  GROUP_FOCUS_FOG_COLOR,
  GROUP_FOCUS_FOG_STRENGTH,
  GROUP_FOCUS_OUTSIDE_LAYER,
} from "@camera-path/render-pipeline";
import { gaussianObjectId } from "3dgs-tile-webgpu";
import { Color, DataTexture, RedFormat, type Object3D } from "three";
import { int, ivec2, mix, textureLoad, uniform, vec3 } from "three/tsl";
import type { Node } from "three/webgpu";

// One byte per object ID, not per Gaussian. Multiple rows avoid the device's
// 1D dimension limit when a long-lived store has allocated many IDs.
const WIDTH = 256;
type Cloud = Pick<Object3D, "layers"> & { readonly objectId: number };

export class TileGroupFocus {
  private outside = new Set<number>();
  private texture = this.makeTexture(1);
  private readonly table = textureLoad(
    this.texture,
    ivec2(int(gaussianObjectId.mod(WIDTH)), int(gaussianObjectId.div(WIDTH))),
  );
  private readonly length = uniform(0, "uint");

  colorNode(base: Node, colorSpace: string) {
    // GaussianPass evaluates this in its native projection/flatten kernel,
    // before sorting and raster blending. Use that pass's source color space
    // and leave each Gaussian's opacity and its depth/pick data alone.
    const fog = new Color(GROUP_FOCUS_FOG_COLOR).getRGB(
      new Color(),
      colorSpace,
    );
    const rgb = vec3(base as Node<"vec3">);
    return gaussianObjectId
      .lessThan(this.length)
      .and(this.table.r.greaterThan(0))
      .select(
        mix(rgb, vec3(fog.r, fog.g, fog.b), GROUP_FOCUS_FOG_STRENGTH),
        rgb,
      );
  }

  sync(clouds: Iterable<Cloud>, active: boolean): boolean {
    if (!active && this.outside.size === 0) return false;
    const outside = new Set<number>();
    let length = 0;
    if (active)
      for (const { objectId, layers } of clouds) {
        if (!layers.isEnabled(GROUP_FOCUS_OUTSIDE_LAYER)) continue;
        outside.add(objectId);
        length = Math.max(length, objectId + 1);
      }
    if (
      outside.size === this.outside.size &&
      [...outside].every((id) => this.outside.has(id))
    )
      return false;
    this.outside = outside;
    this.length.value = length;
    if (length > WIDTH * this.texture.image.height) {
      const previous = this.texture;
      this.texture = this.makeTexture(
        Math.max(previous.image.height * 2, Math.ceil(length / WIDTH)),
      );
      this.table.value = this.texture;
      previous.dispose();
    }
    const data = this.texture.image.data!;
    data.fill(0);
    for (const id of outside) data[id] = 255;
    this.texture.needsUpdate = true;
    return true;
  }

  dispose(): void {
    this.texture.dispose();
  }

  private makeTexture(rows: number) {
    const texture = new DataTexture(
      new Uint8Array(WIDTH * rows),
      WIDTH,
      rows,
      RedFormat,
    );
    texture.name = "Group focus Gaussian object IDs";
    texture.needsUpdate = true;
    return texture;
  }
}
