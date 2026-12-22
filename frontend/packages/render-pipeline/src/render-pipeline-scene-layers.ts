export const RENDER_PIPELINE_SCENE_LAYER = 0;
export const RENDER_PIPELINE_OVERLAY_LAYER = 1;
export const DEPTH_OF_FIELD_AUTOFOCUS_LAYER = 2;
export const RENDER_PIPELINE_PRE_SPLAT_TRANSPARENT_LAYER = 3;
// Visible decoration, deliberately excluded from ordinary scene raycasters.
export const RENDER_PIPELINE_DECORATION_LAYER = 6;
// Non-pickable areas have separate WebGPU depth so the translucent grid cannot erase them.
export const RENDER_PIPELINE_AREA_MEASUREMENT_LAYER = 11;
