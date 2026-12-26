"""Pure decomposition of self-contained, static glTF 2.0 binary scenes."""

import json
import math
import struct
from collections import deque
from collections.abc import Iterator
from dataclasses import dataclass
from decimal import Decimal
from io import BytesIO
from typing import Literal

from .glb import ACCESSOR_COMPONENTS, COMPONENT_BYTES, validate_glb

MAX_SOURCE_BYTES = 128 * 1024**2
MAX_DECOMPOSITION_JSON_BYTES = 8 * 1024**2
MAX_JSON_DEPTH = 64
MAX_NODES = 50_000
MAX_PARTS = 64  # Includes the residual, if present.
MAX_OUTPUT_BYTES = 256 * 1024**2

# These extensions have no references into the scene or node index tables. Do not
# inherit new renderer capabilities without checking whether they survive partitioning.
_STATIC_EXTENSIONS = frozenset(
    {
        "EXT_materials_bump",
        "EXT_mesh_gpu_instancing",
        "EXT_texture_avif",
        "EXT_texture_webp",
        "KHR_materials_anisotropy",
        "KHR_materials_clearcoat",
        "KHR_materials_dispersion",
        "KHR_materials_emissive_strength",
        "KHR_materials_ior",
        "KHR_materials_iridescence",
        "KHR_materials_sheen",
        "KHR_materials_specular",
        "KHR_materials_transmission",
        "KHR_materials_unlit",
        "KHR_materials_volume",
        "KHR_mesh_quantization",
        "KHR_texture_transform",
    }
)
_TEXTURE_EXTENSIONS = ("EXT_texture_avif", "EXT_texture_webp")
_CORE_MATERIAL_TEXTURES = ("normalTexture", "occlusionTexture", "emissiveTexture")
_PBR_TEXTURES = ("baseColorTexture", "metallicRoughnessTexture")
_TRS = {"translation", "rotation", "scale"}
_TRANSFORMS = _TRS | {"matrix"}
_IDENTITY = (1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0)

GlbDecompositionErrorCode = Literal[
    "invalid_glb", "unsupported_feature", "invalid_selection", "no_split", "limit_exceeded"
]
_PartKind = Literal["branch", "residual"]


class GlbDecompositionError(ValueError):
    """Domain error; use `code` for dispatch and `str(error)` for human detail."""

    def __init__(self, code: GlbDecompositionErrorCode, message: str):
        super().__init__(message)
        self.code = code


@dataclass(frozen=True, slots=True)
class GlbDecompositionPart:
    kind: _PartKind
    part_id: str
    source_node_index: int | None
    source_node_indices: tuple[int, ...]  # Emitted node index -> original index.
    matrix: tuple[float, ...]  # Column-major, relative to the source scene frame.
    glb_bytes: bytes


@dataclass(frozen=True, slots=True)
class GlbDecomposition:
    scene_index: int
    wrapper_node_index: int | None
    parts: tuple[GlbDecompositionPart, ...]  # Authored order, then residual (if any).


def _index(value: object, size: int, field: str) -> int:
    if type(value) is not int or not 0 <= value < size:
        raise GlbDecompositionError("invalid_glb", f"Invalid GLB {field} reference")
    return value


def _object(value: object, field: str) -> dict:
    if not isinstance(value, dict):
        raise GlbDecompositionError("invalid_glb", f"Invalid GLB {field}")
    return value


def _objects(document: dict, field: str) -> list[dict]:
    items = document.get(field, [])
    if not isinstance(items, list) or not all(isinstance(item, dict) for item in items):
        raise GlbDecompositionError("invalid_glb", f"Invalid GLB {field}")
    return items


def _unsupported(detail: str) -> GlbDecompositionError:
    return GlbDecompositionError("unsupported_feature", detail)


def _read_source(source: bytes, scene_index: int | None) -> tuple[dict, memoryview, memoryview]:
    if len(source) > MAX_SOURCE_BYTES:
        raise GlbDecompositionError("limit_exceeded", "GLB source exceeds the byte limit")
    json_size = struct.unpack_from("<I", source, 12)[0] if len(source) >= 20 else 0
    if json_size > MAX_DECOMPOSITION_JSON_BYTES:
        raise GlbDecompositionError("limit_exceeded", "GLB JSON exceeds the decomposition limit")
    try:
        document = validate_glb(
            BytesIO(source), len(source), scene_index=scene_index, require_mesh=False
        )
    except RecursionError as exc:
        raise GlbDecompositionError("limit_exceeded", "GLB JSON is nested too deeply") from exc
    except ValueError as exc:
        detail = str(exc)
        if scene_index is not None and detail == "Invalid GLB scene reference":
            raise GlbDecompositionError("invalid_selection", "Scene index is out of range") from exc
        if detail in {
            "GLB files must embed all buffers and textures",
            "Unsupported embedded GLB resource",
            "GLB files must have supported embedded textures",
            "GLB requires an unsupported glTF extension",
        }:
            raise _unsupported(detail) from exc
        raise GlbDecompositionError("invalid_glb", detail) from exc
    raw = memoryview(source)
    return document, raw[20 : 20 + json_size], raw[20 + json_size :]


def _check_static_document(document: dict) -> None:
    for key in ("animations", "skins", "cameras"):
        if key in document:
            raise _unsupported(f"GLB {key} are not supported for static decomposition")

    def extension_names(key: str) -> set[str]:
        names = document.get(key, [])
        if not isinstance(names, list) or not all(isinstance(name, str) for name in names):
            raise GlbDecompositionError("invalid_glb", f"Invalid GLB {key}")
        return set(names)

    used = extension_names("extensionsUsed")
    required = extension_names("extensionsRequired")
    for name in sorted(used | required):
        if name not in _STATIC_EXTENSIONS:
            raise _unsupported(f"GLB extension {name} is not supported for static decomposition")
    if required - used:
        raise GlbDecompositionError("invalid_glb", "Required GLB extensions must be declared used")

    # Inspect actual declarations too; an unsupported optional extension cannot silently
    # be removed just because its author forgot to list it. Extras are opaque metadata.
    def visit(value: object, depth: int, *, extras: bool = False) -> None:
        if depth > MAX_JSON_DEPTH:
            raise GlbDecompositionError("limit_exceeded", "GLB JSON is nested too deeply")
        if isinstance(value, dict):
            if not extras and "extensions" in value:
                for name, payload in _object(value["extensions"], "extensions").items():
                    if name not in _STATIC_EXTENSIONS:
                        raise _unsupported(
                            f"GLB extension {name} is not supported for decomposition"
                        )
                    if name not in used:
                        raise GlbDecompositionError(
                            "invalid_glb", f"Undeclared GLB extension {name}"
                        )
                    _object(payload, f"{name} extension")
            for key, child in value.items():
                visit(child, depth + 1, extras=extras or key == "extras")
        elif isinstance(value, list):
            for child in value:
                visit(child, depth + 1, extras=extras)
        elif type(value) is float and not math.isfinite(value):
            raise GlbDecompositionError("invalid_glb", "GLB JSON values must be finite")

    visit(document, 0)


def _sparse_float_integer(token: str) -> int | None:
    """Normalize exact, bounded JSON integers for sparse validation only (glTF §2.7)."""
    number = float(token)
    if not (0 <= number <= MAX_SOURCE_BYTES and number.is_integer()):
        return None  # No sparse selector, count or offset can exceed the source size limit.
    if number == 0:
        # Distinguish an underflowed fraction from zero with any exponent.
        mantissa = token.lower().partition("e")[0]
        return None if mantissa.strip("-0.") else 0
    integer = int(number)
    return integer if Decimal(token) == integer else None


def _sparse_has_float(sparse: dict) -> bool:
    return any(
        type(region.get(field)) is float
        for region, fields in (
            (sparse, ("count",)),
            (sparse.get("indices"), ("bufferView", "byteOffset", "componentType")),
            (sparse.get("values"), ("bufferView", "byteOffset")),
        )
        if isinstance(region, dict)
        for field in fields
    )


def _check_sparse_region(
    region: dict, views: list[dict], kind: str, span: int, alignment: int
) -> None:
    field = f"sparse accessor {kind}"
    view = views[_index(region.get("bufferView"), len(views), f"{field} buffer view")]
    for property_name in ("byteStride", "target"):
        if property_name in view:
            raise GlbDecompositionError(
                "invalid_glb", f"GLB {field} buffer view must not define {property_name}"
            )
    offset = region.get("byteOffset", 0)
    if type(offset) is not int or offset < 0:
        raise GlbDecompositionError("invalid_glb", f"Invalid GLB {field} byte offset")
    if offset % alignment or (view.get("byteOffset", 0) + offset) % alignment:
        raise GlbDecompositionError("invalid_glb", f"Invalid GLB {field} byte alignment")
    if offset + span > view["byteLength"]:
        raise GlbDecompositionError("invalid_glb", f"GLB {field} extends beyond its buffer view")


def _check_sparse_accessor(accessor: dict, sparse: dict, views: list[dict]) -> None:
    count = sparse.get("count")
    if type(count) is not int or not 1 <= count <= accessor["count"]:
        raise GlbDecompositionError("invalid_glb", "Invalid GLB sparse accessor count")

    indices = _object(sparse.get("indices"), "sparse accessor indices")
    index_type = indices.get("componentType")
    if type(index_type) is not int or index_type not in (5121, 5123, 5125):
        raise GlbDecompositionError(
            "invalid_glb", "Invalid GLB sparse accessor indices component type"
        )
    index_bytes = COMPONENT_BYTES[index_type]
    _check_sparse_region(indices, views, "indices", count * index_bytes, index_bytes)

    values = _object(sparse.get("values"), "sparse accessor values")
    shape = accessor["type"]
    component_bytes = COMPONENT_BYTES[accessor["componentType"]]
    alignment = component_bytes
    if shape.startswith("MAT"):
        # Three.js 0.185.1 GLTFLoader copies at most four sparse components
        # and reads them contiguously, so it cannot load MAT3/4 or padded MAT2.
        if shape != "MAT2" or component_bytes == 1:
            raise _unsupported("GLB sparse matrix layout is not supported by the renderer")
        alignment = 4  # Each column must begin on a four-byte boundary (glTF §3.6.2.4).
    span = count * ACCESSOR_COMPONENTS[shape] * component_bytes
    _check_sparse_region(values, views, "values", span, alignment)


def _check_resource_references(document: dict, json_chunk: memoryview) -> None:
    """Check references not covered by the Library validator; preserve their tables verbatim."""
    materials = _objects(document, "materials")
    textures = _objects(document, "textures")
    images = _objects(document, "images")
    samplers = _objects(document, "samplers")
    views = _objects(document, "bufferViews")
    exact_accessors = None
    for index, accessor in enumerate(document.get("accessors", [])):
        if "sparse" in accessor:
            sparse = _object(accessor["sparse"], "sparse accessor")
            # Reparse at most once, only for sparse floats: the Library's binary64
            # parse can round a fractional token to an integer. Keep its document
            # untouched for all other checks and for deterministic output.
            if exact_accessors is None and _sparse_has_float(sparse):
                exact_accessors = json.loads(
                    str(json_chunk, "utf-8"), parse_float=_sparse_float_integer
                )["accessors"]
            if exact_accessors is not None:
                sparse = exact_accessors[index]["sparse"]
            _check_sparse_accessor(accessor, sparse, views)
    for mesh in document.get("meshes", []):
        if "weights" in mesh:
            raise _unsupported("GLB morph weights are not supported for static decomposition")
        for primitive in mesh["primitives"]:
            if "targets" in primitive:
                raise _unsupported("GLB morph targets are not supported for static decomposition")
            if "material" in primitive:
                _index(primitive["material"], len(materials), "primitive material")
    for texture in textures:
        if "source" in texture:
            _index(texture["source"], len(images), "texture image")
        if "sampler" in texture:
            _index(texture["sampler"], len(samplers), "texture sampler")
        extensions = texture.get("extensions", {})
        for name in _TEXTURE_EXTENSIONS:
            if name in extensions:
                _index(extensions[name].get("source"), len(images), "extension texture image")
        if "source" not in texture and not any(name in extensions for name in _TEXTURE_EXTENSIONS):
            raise GlbDecompositionError("invalid_glb", "GLB texture has no image source")
    for material in materials:
        pbr = _object(material.get("pbrMetallicRoughness", {}), "PBR material")
        infos = [material[key] for key in _CORE_MATERIAL_TEXTURES if key in material]
        infos.extend(pbr[key] for key in _PBR_TEXTURES if key in pbr)
        for name, fields in material.get("extensions", {}).items():
            if name.startswith(("KHR_materials_", "EXT_materials_")):
                infos.extend(value for key, value in fields.items() if key.endswith("Texture"))
        for value in infos:
            info = _object(value, "material texture info")
            _index(info.get("index"), len(textures), "material texture")


def _numbers(value: object, count: int, field: str) -> tuple[float, ...]:
    if (
        not isinstance(value, list)
        or len(value) != count
        or any(type(number) not in (int, float) for number in value)
    ):
        raise GlbDecompositionError("invalid_glb", f"Invalid GLB node {field}")
    try:
        result = tuple(float(number) for number in value)
    except OverflowError as exc:
        raise GlbDecompositionError("invalid_glb", f"GLB node {field} must be finite") from exc
    if not all(math.isfinite(number) for number in result):
        raise GlbDecompositionError("invalid_glb", f"GLB node {field} must be finite")
    return result


def _local_matrix(node: dict) -> tuple[float, ...]:
    if "matrix" in node:
        if _TRS.intersection(node):
            raise GlbDecompositionError("invalid_glb", "GLB node mixes matrix and TRS transforms")
        matrix = _numbers(node["matrix"], 16, "matrix")
        if matrix[3::4] != (0, 0, 0, 1):
            raise GlbDecompositionError("invalid_glb", "GLB node matrix must be affine")
        axes: list[tuple[float, ...]] = []
        for start in (0, 4, 8):
            column = matrix[start : start + 3]
            largest = max(map(abs, column))
            if largest:
                scaled = tuple(value / largest for value in column)
                norm = math.hypot(*scaled)
                axes.append(tuple(value / norm for value in scaled))
        for i, axis in enumerate(axes):
            for other in axes[:i]:
                if abs(sum(x * y for x, y in zip(axis, other, strict=True))) > 1e-5:
                    raise GlbDecompositionError(
                        "invalid_glb", "GLB node matrix must be TRS-decomposable"
                    )
        return matrix

    if not _TRS.intersection(node):
        return _IDENTITY
    tx, ty, tz = _numbers(node.get("translation", [0, 0, 0]), 3, "translation")
    sx, sy, sz = _numbers(node.get("scale", [1, 1, 1]), 3, "scale")
    x, y, z, w = _numbers(node.get("rotation", [0, 0, 0, 1]), 4, "rotation")
    if abs(math.hypot(x, y, z, w) - 1) > 1e-5:
        raise GlbDecompositionError("invalid_glb", "GLB node rotation must be a unit quaternion")
    return (
        (1 - 2 * (y * y + z * z)) * sx,
        2 * (x * y + z * w) * sx,
        2 * (x * z - y * w) * sx,
        0.0,
        2 * (x * y - z * w) * sy,
        (1 - 2 * (x * x + z * z)) * sy,
        2 * (y * z + x * w) * sy,
        0.0,
        2 * (x * z + y * w) * sz,
        2 * (y * z - x * w) * sz,
        (1 - 2 * (x * x + y * y)) * sz,
        0.0,
        tx,
        ty,
        tz,
        1.0,
    )


def _compose(parent: tuple[float, ...], local: tuple[float, ...]) -> tuple[float, ...]:
    result = tuple(
        sum(parent[k * 4 + row] * local[col * 4 + k] for k in range(4))
        for col in range(4)
        for row in range(4)
    )
    if not all(math.isfinite(number) for number in result):
        raise GlbDecompositionError("invalid_glb", "GLB placement matrix must be finite")
    return result


def _check_instancing(node: dict, accessors: list[dict]) -> None:
    instance = node.get("extensions", {}).get("EXT_mesh_gpu_instancing")
    if instance is None:
        return
    attributes = _object(instance.get("attributes"), "GPU instancing attributes")
    if "mesh" not in node or not attributes:
        raise GlbDecompositionError(
            "invalid_glb", "GLB GPU instancing requires a mesh and attributes"
        )
    counts = set()
    for semantic, index in attributes.items():
        accessor = accessors[_index(index, len(accessors), "GPU instancing accessor")]
        shape, component = accessor["type"], accessor["componentType"]
        if semantic in {"TRANSLATION", "SCALE"} and (shape, component) != ("VEC3", 5126):
            raise GlbDecompositionError("invalid_glb", "Invalid GLB GPU instancing TRS accessor")
        if semantic == "ROTATION" and (
            shape != "VEC4"
            or (
                component != 5126
                and not (component in {5120, 5122} and accessor.get("normalized") is True)
            )
        ):
            raise GlbDecompositionError(
                "invalid_glb", "Invalid GLB GPU instancing rotation accessor"
            )
        counts.add(accessor["count"])
    if len(counts) != 1:
        raise GlbDecompositionError("invalid_glb", "GLB GPU instancing attribute counts differ")


def _walk(nodes: list[dict], roots: list[int], *, cut_at: int | None = None) -> Iterator[int]:
    pending = list(reversed(roots))
    while pending:
        index = pending.pop()
        yield index
        if index != cut_at:
            pending.extend(reversed(nodes[index].get("children", [])))


def _validate_forest(
    document: dict, nodes: list[dict]
) -> tuple[list[int | None], list[tuple[float, ...]]]:
    if len(nodes) > MAX_NODES:
        raise GlbDecompositionError("limit_exceeded", "GLB has too many nodes")
    parents: list[int | None] = [None] * len(nodes)
    transforms = []
    for i, node in enumerate(nodes):
        for key in ("skin", "weights", "camera"):
            if key in node:
                raise _unsupported(f"GLB node {key} is not supported for static decomposition")
        if "mesh" in node:
            _index(node["mesh"], len(document.get("meshes", [])), "node mesh")
        _check_instancing(node, document.get("accessors", []))
        transforms.append(_local_matrix(node))
        children = node.get("children", [])
        if not isinstance(children, list):
            raise GlbDecompositionError("invalid_glb", "Invalid GLB child nodes")
        for child in children:
            child = _index(child, len(nodes), "child node")
            if parents[child] is not None:
                raise GlbDecompositionError(
                    "invalid_glb", "Invalid GLB node hierarchy: multiple parents"
                )
            parents[child] = i
    roots = [index for index, parent in enumerate(parents) if parent is None]
    if sum(1 for _ in _walk(nodes, roots)) != len(nodes):
        raise GlbDecompositionError("invalid_glb", "Invalid GLB node hierarchy: cycle")
    for scene in document["scenes"]:
        roots = scene.get("nodes", [])
        if not isinstance(roots, list):
            raise GlbDecompositionError("invalid_glb", "Invalid GLB scene nodes")
        seen = set()
        for root in roots:
            root = _index(root, len(nodes), "scene root node")
            if root in seen or parents[root] is not None:
                raise GlbDecompositionError("invalid_glb", "Invalid GLB scene root hierarchy")
            seen.add(root)
    return parents, transforms


def _part_json(
    document: dict,
    scene: dict,
    nodes: list[dict],
    roots: list[int],
    indices: tuple[int, ...],
    *,
    strip_node: int | None = None,
    cut_at: int | None = None,
) -> bytes:
    remap = {index: new_index for new_index, index in enumerate(indices)}
    exported = []
    for index in indices:
        node = nodes[index].copy()
        if index == strip_node:
            for key in _TRANSFORMS:
                node.pop(key, None)
        if index == cut_at:
            node.pop("children", None)
        elif "children" in node:
            node["children"] = [remap[child] for child in node["children"]]
        exported.append(node)
    selected_scene = {**scene, "nodes": [remap[root] for root in roots]}
    part = {**document, "scene": 0, "scenes": [selected_scene], "nodes": exported}
    try:
        return json.dumps(part, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode(
            "utf-8"
        )
    except UnicodeError as exc:
        raise GlbDecompositionError("invalid_glb", "Invalid GLB JSON text") from exc


def _encode_glb(text: bytes, binary_tail: memoryview) -> bytes:
    pad = -len(text) % 4
    header = struct.pack(
        "<4sIII4s", b"glTF", 2, 20 + len(text) + pad + len(binary_tail), len(text) + pad, b"JSON"
    )
    return b"".join((header, text, b" " * pad, binary_tail))


def decompose_glb(
    source: bytes, *, scene_index: int | None = None, wrapper_node_index: int | None = None
) -> GlbDecomposition:
    """Split the selected scene's roots, or an explicit wrapper's direct children.

    Apply each part's full matrix once outside its GLB, after the source instance
    transform. Branch GLBs have an identity root; descendants retain local poses.
    A wrapper split retains unsplit meshes (including the wrapper's own mesh) in
    one residual with its original hierarchy and an identity placement matrix.
    All returned GLBs are suitable for the existing mesh-only Library validator.
    """
    if not isinstance(source, bytes):
        raise TypeError("GLB decomposition requires immutable source bytes")
    for label, selection in (("Scene", scene_index), ("Wrapper node", wrapper_node_index)):
        if selection is not None and (type(selection) is not int or selection < 0):
            raise GlbDecompositionError(
                "invalid_selection", f"{label} index must be a nonnegative integer"
            )
    document, json_chunk, binary_tail = _read_source(source, scene_index)
    _check_static_document(document)
    _check_resource_references(document, json_chunk)
    nodes = document.get("nodes", [])
    parents, transforms = _validate_forest(document, nodes)
    scenes = document["scenes"]
    default_index = _index(document.get("scene", 0), len(scenes), "default scene")
    selected = default_index if scene_index is None else scene_index
    scene = scenes[selected]
    roots = scene.get("nodes", [])
    branch_roots = roots
    ancestor_chain: list[int] = []
    if wrapper_node_index is not None:
        if wrapper_node_index >= len(nodes):
            raise GlbDecompositionError("invalid_selection", "Wrapper node index is out of range")
        index: int | None = wrapper_node_index
        while index is not None:
            ancestor_chain.append(index)
            index = parents[index]
        if ancestor_chain[-1] not in roots:
            raise GlbDecompositionError(
                "invalid_selection", "Wrapper node is not in the selected scene"
            )
        branch_roots = nodes[wrapper_node_index].get("children", [])
    if len(branch_roots) < 2:
        raise GlbDecompositionError(
            "no_split", "GLB decomposition requires at least two direct branches"
        )
    if len(branch_roots) > MAX_PARTS:
        raise GlbDecompositionError("limit_exceeded", "GLB decomposition has too many parts")

    residual = ()
    if wrapper_node_index is not None:
        remainder = tuple(_walk(nodes, roots, cut_at=wrapper_node_index))
        if any("mesh" in nodes[index] for index in remainder):
            residual = remainder
    part_count = len(branch_roots) + bool(residual)
    if part_count > MAX_PARTS:
        raise GlbDecompositionError("limit_exceeded", "GLB decomposition has too many parts")
    # The BIN chunk (including its original padding) will be copied into every file.
    # Reject known amplification immediately, then finish the exact byte budget on
    # metadata only before constructing even one complete GLB.
    total = part_count * (20 + len(binary_tail))
    if total > MAX_OUTPUT_BYTES:
        raise GlbDecompositionError("limit_exceeded", "GLB parts exceed the aggregate byte limit")

    def checked_json(
        part_roots: list[int],
        indices: tuple[int, ...],
        *,
        strip_node: int | None = None,
        cut_at: int | None = None,
    ) -> bytes:
        nonlocal total
        text = _part_json(
            document, scene, nodes, part_roots, indices, strip_node=strip_node, cut_at=cut_at
        )
        padded_size = len(text) + (-len(text) % 4)
        if padded_size > MAX_DECOMPOSITION_JSON_BYTES:
            raise GlbDecompositionError(
                "limit_exceeded", "GLB part JSON exceeds the decomposition limit"
            )
        total += padded_size
        if total > MAX_OUTPUT_BYTES:
            raise GlbDecompositionError(
                "limit_exceeded", "GLB parts exceed the aggregate byte limit"
            )
        return text

    parent_matrix = _IDENTITY
    for index in reversed(ancestor_chain):
        parent_matrix = _compose(parent_matrix, transforms[index])
    staged: deque[tuple[_PartKind, str, int | None, tuple[int, ...], tuple[float, ...], bytes]] = (
        deque()
    )
    for root in branch_roots:
        indices = tuple(_walk(nodes, [root]))
        if not any("mesh" in nodes[index] for index in indices):
            raise _unsupported(f"GLB split branch at node {root} does not contain a mesh")
        matrix = _compose(parent_matrix, transforms[root])
        text = checked_json([root], indices, strip_node=root)
        staged.append(("branch", f"scene-{selected}-node-{root}", root, indices, matrix, text))
    if residual:
        text = checked_json(roots, residual, cut_at=wrapper_node_index)
        staged.append(
            (
                "residual",
                f"scene-{selected}-residual-{wrapper_node_index}",
                None,
                residual,
                _IDENTITY,
                text,
            )
        )

    parts = []
    # Release each staged JSON chunk as its final GLB is built rather than retaining
    # one extra copy of all JSON alongside all output blobs.
    while staged:
        kind, part_id, root, indices, matrix, text = staged.popleft()
        parts.append(
            GlbDecompositionPart(
                kind, part_id, root, indices, matrix, _encode_glb(text, binary_tail)
            )
        )
    return GlbDecomposition(selected, wrapper_node_index, tuple(parts))
