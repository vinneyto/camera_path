"""Validate self-contained glTF 2.0 binary assets before Library publication."""

import base64
import json
import struct
from typing import BinaryIO

MAX_JSON_BYTES = 32 * 1024**2
IMAGE_TYPES = {"image/png", "image/jpeg", "image/webp", "image/avif"}
COMPONENT_BYTES = {5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4}
ACCESSOR_COMPONENTS = {
    "SCALAR": 1,
    "VEC2": 2,
    "VEC3": 3,
    "VEC4": 4,
    "MAT2": 4,
    "MAT3": 9,
    "MAT4": 16,
}
RENDERER_EXTENSIONS = {
    "EXT_materials_bump",
    "EXT_mesh_gpu_instancing",
    "EXT_texture_avif",
    "EXT_texture_webp",
    "KHR_lights_punctual",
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


def _read(stream: BinaryIO, length: int) -> bytes:
    data = stream.read(length)
    if len(data) != length:
        raise ValueError("Truncated GLB file")
    return data


def _objects(document: dict, name: str) -> list[dict]:
    value = document.get(name, [])
    if not isinstance(value, list) or not all(isinstance(item, dict) for item in value):
        raise ValueError(f"Invalid GLB {name}")
    return value


def _integer(value: object, field: str, minimum: int = 0) -> int:
    if type(value) is not int or value < minimum:
        raise ValueError(f"Invalid GLB {field}")
    return value


def _item(items: list[dict], index: object, field: str) -> dict:
    index = _integer(index, field)
    if index >= len(items):
        raise ValueError(f"Invalid GLB {field} reference")
    return items[index]


def _embedded_data(uri: object, media_types: set[str]) -> bytes:
    if not isinstance(uri, str) or not uri.startswith("data:"):
        raise ValueError("GLB files must embed all buffers and textures")
    media, separator, encoded = uri[5:].partition(";base64,")
    if not separator or media not in media_types or not encoded:
        raise ValueError("Unsupported embedded GLB resource")
    return base64.b64decode(encoded, validate=True)


def _reject_nonfinite_json(token: str) -> None:
    raise ValueError(f"Invalid GLB JSON constant {token}")


def _validate_resources(document: dict, binary_length: int) -> None:
    buffers = _objects(document, "buffers")
    for index, buffer in enumerate(buffers):
        length = _integer(buffer.get("byteLength"), "buffer length", 1)
        if "uri" in buffer:
            data = _embedded_data(
                buffer["uri"], {"application/octet-stream", "application/gltf-buffer"}
            )
            if len(data) != length:
                raise ValueError("GLB embedded buffer length does not match")
        elif index != 0 or not length <= binary_length <= length + 3:
            raise ValueError("GLB binary buffer length does not match")

    views = _objects(document, "bufferViews")
    for view in views:
        buffer = _item(buffers, view.get("buffer"), "buffer")
        offset = _integer(view.get("byteOffset", 0), "buffer view offset")
        length = _integer(view.get("byteLength"), "buffer view length", 1)
        if offset + length > buffer["byteLength"]:
            raise ValueError("GLB buffer view extends beyond its buffer")

    for image in _objects(document, "images"):
        media = image.get("mimeType")
        if "uri" in image and "bufferView" not in image:
            _embedded_data(image["uri"], IMAGE_TYPES)
        elif "uri" not in image and isinstance(media, str) and media in IMAGE_TYPES:
            _item(views, image.get("bufferView"), "image buffer view")
        else:
            raise ValueError("GLB files must have supported embedded textures")


def _validate_scene(document: dict, scene_index: int | None, require_mesh: bool) -> None:
    meshes = _objects(document, "meshes")
    accessors = _objects(document, "accessors")
    views = _objects(document, "bufferViews")
    for accessor in accessors:
        count = _integer(accessor.get("count"), "accessor count", 1)
        component_type = _integer(accessor.get("componentType"), "accessor component type")
        shape = accessor.get("type")
        if (
            component_type not in COMPONENT_BYTES
            or not isinstance(shape, str)
            or shape not in ACCESSOR_COMPONENTS
        ):
            raise ValueError("Invalid GLB accessor type")
        element_bytes = COMPONENT_BYTES[component_type] * ACCESSOR_COMPONENTS[shape]
        if "bufferView" in accessor:
            view = _item(views, accessor["bufferView"], "accessor buffer view")
            offset = _integer(accessor.get("byteOffset", 0), "accessor offset")
            stride = _integer(
                view.get("byteStride", element_bytes), "buffer view stride", element_bytes
            )
            if offset + (count - 1) * stride + element_bytes > view["byteLength"]:
                raise ValueError("GLB accessor extends beyond its buffer view")
    for mesh in meshes:
        primitives = _objects(mesh, "primitives")
        if not primitives:
            raise ValueError("GLB meshes must contain geometry")
        for primitive in primitives:
            attributes = primitive.get("attributes")
            if not isinstance(attributes, dict) or "POSITION" not in attributes:
                raise ValueError("GLB mesh is missing vertex positions")
            for index in attributes.values():
                _item(accessors, index, "vertex accessor")
            if "indices" in primitive:
                _item(accessors, primitive["indices"], "index accessor")

    nodes = _objects(document, "nodes")
    if scene_index is None:
        scene_index = document.get("scene", 0)
    scene = _item(_objects(document, "scenes"), scene_index, "scene")
    roots = scene.get("nodes", [])
    if not isinstance(roots, list):
        raise ValueError("Invalid GLB scene nodes")

    seen = set()
    pending = list(roots)
    has_mesh = False
    while pending:
        index = pending.pop()
        node = _item(nodes, index, "node")
        if index in seen:
            raise ValueError("Invalid GLB node hierarchy")
        seen.add(index)
        if "mesh" in node:
            _item(meshes, node["mesh"], "mesh")
            has_mesh = True
        children = node.get("children", [])
        if not isinstance(children, list):
            raise ValueError("Invalid GLB child nodes")
        pending.extend(children)
    if require_mesh and not has_mesh:
        raise ValueError("GLB default scene must contain a mesh")


def validate_glb(
    stream: BinaryIO, size: int, *, scene_index: int | None = None, require_mesh: bool = True
) -> dict:
    """Validate the default publishable scene, or inspect a specific scene for decomposition."""
    signature, version, total = struct.unpack("<4sII", _read(stream, 12))
    if signature != b"glTF" or version != 2 or total != size:
        raise ValueError("Expected a complete glTF 2.0 binary file")
    length, kind = struct.unpack("<I4s", _read(stream, 8))
    if kind != b"JSON" or length % 4 or not 0 < length <= min(size - 20, MAX_JSON_BYTES):
        raise ValueError("Invalid or oversized GLB JSON chunk")
    document = json.loads(
        _read(stream, length).decode("utf-8"), parse_constant=_reject_nonfinite_json
    )
    asset = document.get("asset") if isinstance(document, dict) else None
    if not isinstance(asset, dict) or asset.get("version") != "2.0":
        raise ValueError("Expected a glTF 2.0 document")
    if asset.get("minVersion", "2.0") != "2.0":
        raise ValueError("GLB requires an unsupported glTF version")
    required = document.get("extensionsRequired", [])
    if not isinstance(required, list) or not all(
        isinstance(name, str) and name in RENDERER_EXTENSIONS for name in required
    ):
        raise ValueError("GLB requires an unsupported glTF extension")
    binary_length = 0
    if size > 20 + length:
        binary_length, kind = struct.unpack("<I4s", _read(stream, 8))
        if kind != b"BIN\x00" or binary_length % 4 or size != 28 + length + binary_length:
            raise ValueError("Invalid GLB binary chunk")
    _validate_resources(document, binary_length)
    _validate_scene(document, scene_index, require_mesh)
    return document
