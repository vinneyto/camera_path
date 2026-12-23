"""Read static GLB part bounds and project them onto the saved comment camera.

Part IDs refer to glTF nodes, not semantic components or Sculta selectors.
POSITION bounds are accessor metadata; no mesh decompression or code runs.
"""

import io
import math
from itertools import product

from PIL import Image, ImageDraw, ImageFont

from camera_path_api import Rejected
from workers import glb_check


MAX_NODES = 1024
MAX_PARTS = 64
MAX_ANNOTATED = 12
IDENTITY = (1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1)
COLORS = ("#64e5ff", "#ffe56b", "#f69cff", "#a4ff87", "#ffb08d", "#b3baff")


def finite(values, size):
    if not isinstance(values, (tuple, list)) or len(values) != size or any(
        type(value) not in (int, float) or abs(value) > 1e15 or not math.isfinite(value)
        for value in values
    ):
        raise Rejected("Invalid numeric model or camera metadata")
    return tuple(values)


def multiply(a, b):
    return tuple(sum(a[k * 4 + row] * b[col * 4 + k] for k in range(4))
                 for col in range(4) for row in range(4))


def transform(matrix, point):
    return tuple(sum(matrix[k * 4 + row] * point[k] for k in range(4)) for row in range(4))


def affine(values):
    matrix = finite(values, 16)
    if matrix[3::4] != (0, 0, 0, 1):
        raise Rejected("Expected an affine model transform")
    return matrix


def compose(position, quaternion, scale):
    tx, ty, tz = finite(position, 3)
    x, y, z, w = finite(quaternion, 4)
    sx, sy, sz = finite(scale, 3)
    if abs(x*x + y*y + z*z + w*w - 1) > 1e-5 or not sx or not sy or not sz:
        raise Rejected("Invalid model rotation or scale")
    return (
        (1 - 2*(y*y + z*z))*sx, 2*(x*y + z*w)*sx, 2*(x*z - y*w)*sx, 0,
        2*(x*y - z*w)*sy, (1 - 2*(x*x + z*z))*sy, 2*(y*z + x*w)*sy, 0,
        2*(x*z + y*w)*sz, 2*(y*z - x*w)*sz, (1 - 2*(x*x + y*y))*sz, 0,
        tx, ty, tz, 1,
    )


def placement_transform(scene, anchored):
    by_id = {row["id"]: row for row in scene}
    current = anchored
    chain = []
    seen = set()
    while current is not None:
        identifier = current["id"]
        if identifier in seen or len(chain) >= MAX_NODES:
            raise Rejected("Invalid scene placement hierarchy")
        if not current["visible"]:
            raise Rejected("Anchored model or its parent is hidden")
        seen.add(identifier)
        chain.append(compose(current["position"], current["quaternion"], current["scale"]))
        parent = current.get("parent_id")
        if parent is not None and parent not in by_id:
            raise Rejected("Anchored model's parent is unavailable")
        current = by_id[parent] if parent is not None else None
    result = IDENTITY
    for matrix in reversed(chain):
        result = affine(multiply(result, matrix))
    return result


def get_item(items, index):
    if type(index) is not int or not isinstance(items, list) or not 0 <= index < len(items):
        raise Rejected("Invalid GLB part reference")
    return items[index]


def mesh_bounds(model, mesh):
    primitives = mesh["primitives"]
    if not 1 <= len(primitives) <= 64:
        raise Rejected("Unsupported primitive count in a GLB part")
    bounds = []
    vertices = 0
    for primitive in primitives:
        if primitive.get("mode", 4) not in (4, 5, 6) or primitive.get("targets"):
            raise Rejected("Part inspection supports static triangle meshes only")
        accessor = get_item(model["accessors"], primitive["attributes"]["POSITION"])
        if accessor["type"] != "VEC3" or accessor["componentType"] != 5126 or accessor.get("normalized"):
            raise Rejected("Part inspection requires unquantized GLB positions")
        lo, hi = finite(accessor["min"], 3), finite(accessor["max"], 3)
        count = accessor["count"]
        if any(a > b for a, b in zip(lo, hi)) or type(count) is not int or not 3 <= count <= 10_000_000:
            raise Rejected("Invalid GLB POSITION bounds")
        bounds.extend((lo, hi))
        vertices += count
    lo, hi = extent(bounds)
    return lo, hi, vertices, len(primitives)


def extent(points):
    axes = list(zip(*points))
    return tuple(map(min, axes)), tuple(map(max, axes))


def corners(lo, hi):
    return list(product(*zip(lo, hi)))


def world_points(matrix, local):
    return [finite(transform(matrix, (*point, 1)), 4)[:3] for point in local]


def dimensions(points):
    lo, hi = extent(points)
    return {"min": lo, "max": hi, "size": tuple(b - a for a, b in zip(lo, hi))}


def display_name(value):
    return "".join(c for c in value[:100] if c.isprintable()) if isinstance(value, str) else ""


def parts_for(payload, placement):
    model = glb_check(payload)
    try:
        nodes = model["nodes"]
        roots = get_item(model["scenes"], model.get("scene", 0))["nodes"]
        if (len(nodes) > MAX_NODES or len(roots) > MAX_NODES or model.get("animations")):
            raise Rejected("Part inspection supports bounded static GLB scenes only")
        pending = [(index, IDENTITY) for index in reversed(roots)]
        seen = set()
        cache = {}
        parts = []
        while pending:
            index, parent = pending.pop()
            node = get_item(nodes, index)
            if index in seen or node.get("skin") is not None or "EXT_mesh_gpu_instancing" in node.get("extensions", {}):
                raise Rejected("Repeated, skinned or instanced GLB nodes cannot be mapped reliably")
            seen.add(index)
            local = affine(node["matrix"]) if "matrix" in node else compose(
                node.get("translation", (0, 0, 0)), node.get("rotation", (0, 0, 0, 1)),
                node.get("scale", (1, 1, 1)),
            )
            matrix = affine(multiply(parent, local))
            children = node.get("children", [])
            if len(children) + len(pending) + len(seen) > MAX_NODES:
                raise Rejected("GLB node budget exceeded")
            pending.extend((child, matrix) for child in reversed(children))
            if "mesh" not in node:
                continue
            if len(parts) == MAX_PARTS:
                raise Rejected(f"Part inspection supports at most {MAX_PARTS} mesh nodes")
            mesh_idx = node["mesh"]
            mesh = get_item(model["meshes"], mesh_idx)
            if mesh_idx not in cache:
                cache[mesh_idx] = mesh_bounds(model, mesh)
            lo, hi, vertices, primitive_count = cache[mesh_idx]
            model_points = world_points(matrix, corners(lo, hi))
            placed_points = world_points(placement, model_points)
            parts.append({
                "part_id": f"P{index + 1}", "node_index": index, "mesh_index": mesh_idx,
                "node_name": display_name(node.get("name")), "mesh_name": display_name(mesh.get("name")),
                "primitive_count": primitive_count, "position_accessor_vertices": vertices,
                "model_bounds_m": dimensions(model_points), "placed_bounds_m": dimensions(placed_points),
                "placed_corners": placed_points,
            })
    except (KeyError, TypeError, AttributeError, OverflowError):
        raise Rejected("Malformed GLB model metadata") from None
    if not parts:
        raise Rejected("Active GLB scene has no mapped static mesh parts")
    return parts


def project_box(points, matrix, depth):
    """Clip the box edges in homogeneous coordinates before perspective divide."""
    vertices = [finite(transform(matrix, (*point, 1)), 4) for point in points]
    # Inside is dot(plane, point) >= 0. Check positive w again before division.
    planes = [(1, 0, 0, 1), (-1, 0, 0, 1), (0, 1, 0, 1), (0, -1, 0, 1),
              (0, 0, 1, 1 if depth == "minus_one_to_one" else 0), (0, 0, -1, 1)]
    ndc = []
    for i, a in enumerate(vertices):
        for bit in (1, 2, 4):
            j = i ^ bit
            if j < i:
                continue
            b = vertices[j]
            first, last = 0, 1
            for plane in planes:
                da = sum(x*y for x, y in zip(plane, a))
                db = sum(x*y for x, y in zip(plane, b))
                if da < 0 and db < 0:
                    break
                if da < 0:
                    first = max(first, da / (da - db))
                if db < 0:
                    last = min(last, da / (da - db))
            else:
                if first <= last:
                    for t in (first, last):
                        x, y, _, w = (u + (v-u)*t for u, v in zip(a, b))
                        if w > 1e-10:
                            ndc.append((max(0, min(1, (x/w + 1)/2)), max(0, min(1, (1 - y/w)/2))))
    if not ndc:
        return None
    lo, hi = extent(ndc)
    return (*lo, *hi)


def annotated_view(payload, annotation, parts, selected):
    if annotation["ndc_depth"] not in ("minus_one_to_one", "zero_to_one"):
        raise Rejected("Unsupported screenshot camera depth convention")
    clip = multiply(finite(annotation["projection_matrix"], 16), finite(annotation["view_matrix"], 16))
    with Image.open(io.BytesIO(payload)) as original:
        if (original.format != "PNG" or original.size != (annotation["raster_width"], annotation["raster_height"])
                or original.width * original.height > 12_000_000):
            raise Rejected("Screenshot pixels do not match the saved camera metadata")
        image = original.convert("RGB")
    image.thumbnail((1280, 1280))
    draw = ImageDraw.Draw(image)
    font = ImageFont.load_default(size=max(12, min(21, image.width // 60)))
    marked = []
    label_boxes = []
    for part in parts:
        part_id = part["part_id"]
        if part_id not in selected:
            continue
        bounds = project_box(part["placed_corners"], clip, annotation["ndc_depth"])
        if not bounds or len(marked) >= MAX_ANNOTATED:
            continue
        x0, y0, x1, y1 = [round(value * (size - 1)) for value, size in zip(bounds, image.size * 2)]
        color = COLORS[len(marked) % len(COLORS)]
        draw.rectangle((x0, y0, x1, y1), outline="#101820", width=4)
        draw.rectangle((x0, y0, x1, y1), outline=color, width=2)
        label = f"{part_id}"
        _, _, label_w, label_h = draw.textbbox((0, 0), label, font=font, anchor="lt")
        label_w, label_h = label_w + 8, label_h + 6
        left = max(0, min(x0, image.width - label_w))
        top = max(0, min(y0 - label_h, image.height - label_h))
        for shift in range(len(label_boxes) + 1):
            candidate = (top + shift * label_h) % max(1, image.height - label_h + 1)
            if not any(left < r and left + label_w > l and candidate < b and candidate + label_h > t
                       for l, t, r, b in label_boxes):
                top = candidate
                break
        rect = (left, top, left + label_w, top + label_h)
        draw.line((left, top, x0, y0), fill=color, width=2)
        draw.rectangle(rect, fill="#101820", outline=color)
        draw.text((left + 4, top + 3), label, fill=color, font=font, anchor="lt")
        label_boxes.append(rect)
        marked.append({"part_id": part_id, "screen_bbox_uv": bounds, "color": color})
    if not marked:
        return None, []
    out = io.BytesIO()
    image.save(out, format="PNG")
    return out.getvalue(), marked