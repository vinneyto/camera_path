import {
  GROUP_FOCUS_FOG_COLOR,
  GROUP_FOCUS_FOG_STRENGTH,
} from "@camera-path/render-pipeline";
import { dyno } from "@sparkjsdev/spark";
import { Color, Vector3 } from "three";

// A renderer-owned modifier on this cloud only; neither source colors nor
// Spark's shared compositor material are touched.
export function createSparkGroupFocusModifier() {
  const fog = new Color(GROUP_FOCUS_FOG_COLOR);
  return dyno.dynoBlock(
    { covsplat: dyno.CovSplat },
    { covsplat: dyno.CovSplat },
    ({ covsplat }) => {
      if (!covsplat) throw new Error("Missing Gaussian covariance input");
      const { rgb } = dyno.splitCovSplat(covsplat).outputs;
      return {
        covsplat: dyno.combineCovSplat({
          covsplat,
          rgb: dyno.mix(
            rgb,
            dyno.dynoVec3(new Vector3(fog.r, fog.g, fog.b)),
            dyno.dynoFloat(GROUP_FOCUS_FOG_STRENGTH),
          ),
        }),
      };
    },
  );
}
