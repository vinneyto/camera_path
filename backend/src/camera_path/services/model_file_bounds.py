"""Best-effort, bounded-memory extraction outside database writer transactions."""

import json
import math
import struct
import tempfile
import zipfile
import zlib
from itertools import product
from typing import BinaryIO

import numpy as np

from camera_path.models import BoundingBox
from camera_path.services.glb import validate_glb
from camera_path.services.library_storage import LibraryStorage
from camera_path.services.scene_transforms import transformed_offset

BOUNDED_FORMATS = frozenset({"glb", "ply", "sog"})
_CHUNK = 1024**2
_FLOAT32_MAX = float(np.finfo(np.float32).max)
_PLY_TYPES = {
    "char": "i1",
    "uchar": "u1",
    "short": "<i2",
    "ushort": "<u2",
    "int": "<i4",
    "uint": "<u4",
    "float": "<f4",
    "double": "<f8",
}
_GAUSSIAN_FIELDS = {
    "x",
    "y",
    "z",
    "opacity",
    *(f"scale_{i}" for i in range(3)),
    *(f"f_dc_{i}" for i in range(3)),
    *(f"rot_{i}" for i in range(4)),
}


def _numeric_vector(value, length):
    if (
        not isinstance(value, list)
        or len(value) != length
        or not all(type(item) in (float, int) and math.isfinite(item) for item in value)
    ):
        raise ValueError("Invalid bounds vector")
    return value


def static_glb_bounds(document: dict) -> BoundingBox | None:
    """Use the POSITION accessor boxes in the validated default scene, with node transforms."""
    # Sparse accessors still have authoritative min/max. Skinning, morphing and GPU
    # instance transforms do not; don't present an undeformed subset as the full model.
    if document.get("animations"):
        return None
    nodes, meshes, accessors = (document[key] for key in ("nodes", "meshes", "accessors"))
    roots = document["scenes"][document.get("scene", 0)].get("nodes", [])
    pending = [(node, np.eye(4)) for node in roots]
    lo, hi = np.full(3, np.inf), np.full(3, -np.inf)
    try:
        with np.errstate(over="raise", invalid="raise"):
            while pending:
                index, parent = pending.pop()
                node = nodes[index]
                world = parent @ _glb_node_matrix(node)
                pending.extend((child, world) for child in node.get("children", []))
                if "mesh" not in node:
                    continue
                if "skin" in node or "EXT_mesh_gpu_instancing" in node.get("extensions", {}):
                    return None
                for primitive in meshes[node["mesh"]]["primitives"]:
                    if primitive.get("targets"):
                        return None
                    accessor = accessors[primitive["attributes"]["POSITION"]]
                    if accessor["type"] != "VEC3" or accessor["componentType"] != 5126:
                        return None
                    lower = _numeric_vector(accessor.get("min"), 3)
                    upper = _numeric_vector(accessor.get("max"), 3)
                    if any(
                        a > b or max(abs(a), abs(b)) > _FLOAT32_MAX
                        for a, b in zip(lower, upper, strict=True)
                    ):
                        return None
                    corners = np.array(list(product(*zip(lower, upper, strict=True))), dtype=float)
                    points = corners @ world[:3, :3].T + world[:3, 3]
                    lo = np.minimum(lo, points.min(axis=0))
                    hi = np.maximum(hi, points.max(axis=0))
        return BoundingBox(min=lo.tolist(), max=hi.tolist())
    except (ValueError, TypeError, KeyError, OverflowError, FloatingPointError):
        return None


def _glb_node_matrix(node):
    if "matrix" in node:
        matrix = np.array(_numeric_vector(node["matrix"], 16), dtype=float).reshape(
            (4, 4), order="F"
        )
        if list(matrix[3]) != [0, 0, 0, 1]:
            raise ValueError("Expected an affine GLB node matrix")
        return matrix
    scale = _numeric_vector(node.get("scale", [1, 1, 1]), 3)
    quaternion = _numeric_vector(node.get("rotation", [0, 0, 0, 1]), 4)
    if not math.isclose(math.hypot(*quaternion), 1.0, abs_tol=1e-4):
        raise ValueError("Expected a unit GLB quaternion")
    matrix = np.eye(4)
    matrix[:3, :3] = np.array([transformed_offset(quaternion, scale, axis) for axis in np.eye(3)]).T
    matrix[:3, 3] = _numeric_vector(node.get("translation", [0, 0, 0]), 3)
    return matrix


def _ply_bounds(stream: BinaryIO, size: int) -> BoundingBox | None:
    # Match the renderer's standard uncompressed Gaussian PLY layout (not point clouds
    # or packed variants). Decode positions in chunks, without loading the model in RAM.
    prefix = stream.read(min(size, 64 * 1024))
    pos = 0
    lines = []
    for line in prefix.splitlines(keepends=True):
        pos += len(line)
        fields = line.strip().split()
        if fields == [b"end_header"] and line.endswith(b"\n"):
            break
        if fields and fields[0] not in (b"comment", b"obj_info"):
            lines.append(fields)
    else:
        return None
    if lines[:2] != [[b"ply"], [b"format", b"binary_little_endian", b"1.0"]]:
        return None
    elements = []
    for fields in lines[2:]:
        directive, kind, value = fields
        if directive == b"element" and value.isdigit():
            elements.append((kind, int(value), []))
        elif directive == b"property" and elements:
            elements[-1][2].append((value.decode("ascii"), _PLY_TYPES[kind.decode("ascii")]))
        else:
            return None
    if len(elements) != 1 or elements[0][0] != b"vertex":
        return None
    _, count, props = elements[0]
    names = {name for name, _ in props}
    sh = {name for name in names if name.startswith("f_rest_")}
    if (
        not count
        or not names >= _GAUSSIAN_FIELDS
        or len(sh) not in (0, 9, 24, 45)
        or sh != {f"f_rest_{i}" for i in range(len(sh))}
    ):
        return None
    dtype = np.dtype(props)
    if pos + count * dtype.itemsize > size:
        return None
    lo, hi = np.full(3, np.inf), np.full(3, -np.inf)
    data = prefix[pos:]
    batch = max(1, _CHUNK // dtype.itemsize)
    for start in range(0, count, batch):
        rows = min(count - start, batch)
        length = rows * dtype.itemsize
        if len(data) < length:
            data += stream.read(length - len(data))
        if len(data) < length:
            return None
        vertices = np.frombuffer(data[:length], dtype=dtype)
        data = data[length:]
        # Spark/WebGPU store positions as float32, including double input properties.
        with np.errstate(over="raise", invalid="raise"):
            for i, axis in enumerate("xyz"):
                values = vertices[axis].astype(np.float32)
                lower, upper = float(np.min(values)), float(np.max(values))
                if not (math.isfinite(lower) and math.isfinite(upper)):
                    return None
                lo[i], hi[i] = min(lo[i], lower), max(hi[i], upper)
    return BoundingBox(min=lo.tolist(), max=hi.tolist())


def _texture_size(header: bytes):
    """Read PNG IHDR or WebP canvas dimensions without decoding pixel data."""
    if len(header) < 30:
        return None
    if header.startswith(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR"):
        return struct.unpack_from(">II", header, 16)
    if header[:4] != b"RIFF" or header[8:12] != b"WEBP":
        return None
    kind = header[12:16]
    if kind == b"VP8X":
        if header[20] & 2:  # Animated textures aren't a single plane.
            return None
        return (
            int.from_bytes(header[24:27], "little") + 1,
            int.from_bytes(header[27:30], "little") + 1,
        )
    if kind == b"VP8L" and header[20] == 0x2F:
        packed = int.from_bytes(header[21:25], "little")
        return ((packed & 0x3FFF) + 1, ((packed >> 14) & 0x3FFF) + 1)
    if kind == b"VP8 " and header[23:26] == b"\x9d\x01\x2a":
        return tuple(v & 0x3FFF for v in struct.unpack_from("<HH", header, 26))
    return None


def _sog_archive_bounds(stream: BinaryIO, size: int) -> BoundingBox | None:
    # Cap the central directory before ZipFile reads it; do not inflate texture data.
    # Normal SOG archives use standard ZIP, with a handful of entries and no comment.
    if size < 22:
        return None
    stream.seek(max(0, size - 65557))
    tail = stream.read(65557)
    end = tail.rfind(b"PK\x05\x06")
    if end < 0 or len(tail) - end < 22:
        return None
    _, disk, cd_disk, disk_count, count, cd_size, cd_offset, comment = struct.unpack_from(
        "<4s4H2IH", tail, end
    )
    if (
        disk
        or cd_disk
        or disk_count != count
        or not 1 <= count <= 128
        or cd_size > _CHUNK
        or cd_offset + cd_size != size - len(tail) + end
        or end + 22 + comment != len(tail)
    ):
        return None
    with zipfile.ZipFile(stream) as archive:
        names = archive.namelist()
        meta_names = [name for name in names if name.rsplit("/", 1)[-1] == "meta.json"]
        if len(names) != count or len(set(names)) != count or len(meta_names) != 1:
            return None
        member = archive.getinfo(meta_names[0])
        supported_compression = {zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED}
        if member.file_size > _CHUNK or member.compress_type not in supported_compression:
            return None
        metadata = json.loads(archive.read(member))
        means = metadata["means"]
        version = metadata.get("version", 1)
        if version == 2:
            splats = metadata["count"]
            for channel in ("scales", "sh0"):
                _numeric_vector(metadata[channel]["codebook"], 256)
        elif version == 1:
            splats, channels = means["shape"]
            if channels != 3 or metadata["quats"]["encoding"] != "quaternion_packed":
                return None
            for channel, length in (("scales", 3), ("sh0", 4)):
                _numeric_vector(metadata[channel]["mins"], length)
                _numeric_vector(metadata[channel]["maxs"], length)
        else:
            return None
        if type(splats) is not int or splats <= 0:
            return None
        prefix = member.filename.removesuffix("meta.json")
        textures = set()
        dimensions = None
        for channel, length in (("means", 2), ("scales", 1), ("quats", 1), ("sh0", 1)):
            files = metadata[channel]["files"]
            if not isinstance(files, list) or len(files) != length:
                return None
            for name in files:
                texture = archive.getinfo(prefix + name)
                if (
                    texture.filename in textures
                    or texture.compress_type not in supported_compression
                ):
                    return None
                textures.add(texture.filename)
                with archive.open(texture) as image:
                    plane = _texture_size(image.read(30))
                if plane is None or math.prod(plane) < splats:
                    return None
                if dimensions is not None and dimensions != plane:
                    return None
                dimensions = plane
        # SOG quantizes center positions in signed log1p space. The ranges define
        # the decoder's envelope independently of color, opacity and splat scale.
        lo, hi = (_numeric_vector(means[key], 3) for key in ("mins", "maxs"))
        lo = [math.copysign(math.expm1(abs(v)), v) for v in lo]
        hi = [math.copysign(math.expm1(abs(v)), v) for v in hi]
        if max(map(abs, lo + hi)) > _FLOAT32_MAX:
            return None
        return BoundingBox(min=lo, max=hi)


def _sog_bounds(stream: BinaryIO, size: int) -> BoundingBox | None:
    if stream.seekable():
        return _sog_archive_bounds(stream, size)
    # S3's response stream isn't seekable. Spool to disk (never an unbounded allocation).
    with tempfile.TemporaryFile() as spool:
        remaining = size
        while remaining:
            chunk = stream.read(min(_CHUNK, remaining))
            if not chunk:
                return None
            spool.write(chunk)
            remaining -= len(chunk)
        return _sog_archive_bounds(spool, size)


def model_file_bounds(stream: BinaryIO, file_format: str, size: int) -> BoundingBox | None:
    """Unusable or unsupported geometry has no box, without changing file validation."""
    try:
        if file_format == "ply":
            return _ply_bounds(stream, size)
        if file_format == "sog":
            return _sog_bounds(stream, size)
        if file_format == "glb":
            return static_glb_bounds(validate_glb(stream, size))
    except (
        KeyError,
        TypeError,
        ValueError,
        IndexError,
        OSError,
        EOFError,
        OverflowError,
        FloatingPointError,
        RuntimeError,
        zipfile.BadZipFile,
        zlib.error,
        struct.error,
    ):
        return None
    return None


def read_model_file_bounds(
    storage: LibraryStorage, key: str, file_format: str, size: int
) -> BoundingBox | None:
    if file_format not in BOUNDED_FORMATS:
        return None
    try:
        with storage.open_reader(key) as stream:
            return model_file_bounds(stream, file_format, size)
    except (OSError, ValueError):
        # Optional metadata must not change existing upload validation.
        return None
