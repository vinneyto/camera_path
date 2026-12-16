import json
import math
import struct
from io import BytesIO
from typing import Any
from zipfile import ZIP_DEFLATED, ZipFile

import pytest
from PIL import Image

from camera_path.services.model_file_bounds import model_file_bounds


def gaussian_ply(*points):
    fields = "x y z f_dc_0 f_dc_1 f_dc_2 opacity scale_0 scale_1 scale_2 rot_0 rot_1 rot_2 rot_3"
    header = f"ply\nformat binary_little_endian 1.0\nelement vertex {len(points)}\n"
    header += "".join(f"property float {name}\n" for name in fields.split()) + "end_header\n"
    return header.encode() + b"".join(
        struct.pack("<14f", *point, 0, 0, 0, 1, -3, -3, -3, 1, 0, 0, 0) for point in points
    )


def sog_fixture(*, version=2, meta_changes=None, omit=None):
    lo, hi = [-3, 0, -0.5], [2, 4, 7]
    pixels = {
        "lo": [(0, 0, 0, 255), (255, 255, 255, 255)],
        "hi": [(0, 0, 0, 255), (255, 255, 255, 255)],
        "scale": [(0, 0, 0, 255)] * 2,
        "quat": [(127, 127, 127, 255)] * 2,
        "sh": [(0, 0, 0, 255)] * 2,
    }
    means = {
        "files": ["lo.webp", "hi.webp"],
        "mins": [math.copysign(math.log1p(abs(v)), v) for v in lo],
        "maxs": [math.log1p(v) for v in hi],
    }
    meta: dict[str, Any] = {
        "means": means,
        "scales": {"files": ["scale.webp"]},
        "quats": {"files": ["quat.webp"]},
        "sh0": {"files": ["sh.webp"]},
    }
    if version == 2:
        meta.update(version=2, count=2)
        for channel in ("scales", "sh0"):
            meta[channel]["codebook"] = [0] * 256
    else:
        means["shape"] = [2, 3]
        meta["quats"]["encoding"] = "quaternion_packed"
        for channel, length in (("scales", 3), ("sh0", 4)):
            meta[channel].update(mins=[0] * length, maxs=[1] * length)
    if meta_changes:
        meta.update(meta_changes)
    out = BytesIO()
    with ZipFile(out, "w", ZIP_DEFLATED) as archive:
        archive.writestr("nested/meta.json", json.dumps(meta))
        for name, colors in pixels.items():
            if name == omit:
                continue
            image = Image.new("RGBA", (2, 1))
            image.putdata(colors)
            data = BytesIO()
            image.save(data, format="WEBP", lossless=True)
            archive.writestr(f"nested/{name}.webp", data.getvalue())
    return out.getvalue()


class NonSeekable(BytesIO):
    def seekable(self):
        return False

    def seek(self, *_):
        raise OSError("not seekable")


@pytest.mark.parametrize("version", [1, 2])
@pytest.mark.parametrize("reader", [BytesIO, NonSeekable])
def test_sog_ranges_are_inverted_to_center_bounds(version, reader):
    data = sog_fixture(version=version)
    bbox = model_file_bounds(reader(data), "sog", len(data))
    assert bbox is not None
    assert bbox.min == pytest.approx([-3, 0, -0.5])
    assert bbox.max == pytest.approx([2, 4, 7])


@pytest.mark.parametrize(
    "data", [b"PK\x03\x04", sog_fixture(omit="lo"), sog_fixture(meta_changes={"count": 3})]
)
def test_sog_with_unusable_bounds_is_unknown(data):
    assert model_file_bounds(BytesIO(data), "sog", len(data)) is None


def test_static_glb_uses_full_node_transform_and_default_scene():
    from test_glb import textured_glb

    data = textured_glb(
        {
            "nodes": [
                {"children": [1], "rotation": [0, 0, math.sqrt(0.5), math.sqrt(0.5)]},
                {"mesh": 0, "matrix": [2, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 6, 8, 1]},
                {"mesh": 0, "translation": [999, 999, 999]},
            ],
        }
    )
    bbox = model_file_bounds(BytesIO(data), "glb", len(data))
    assert bbox is not None
    assert bbox.min == pytest.approx([-7, 3, 8])
    assert bbox.max == pytest.approx([-5, 7, 8])


def test_glb_animated_or_instanced_models_do_not_claim_static_bounds():
    from test_glb import textured_glb

    for change in (
        {"animations": [{"samplers": [], "channels": []}]},
        {"nodes": [{"mesh": 0, "extensions": {"EXT_mesh_gpu_instancing": {}}}]},
    ):
        data = textured_glb(change)
        assert model_file_bounds(BytesIO(data), "glb", len(data)) is None


def test_binary_point_cloud_is_not_a_gaussian_ply():
    data = (
        b"ply\nformat binary_little_endian 1.0\nelement vertex 1\n"
        b"property float x\nproperty float y\nproperty float z\nend_header\n"
        + struct.pack("<3f", 0, 0, 0)
    )
    assert model_file_bounds(BytesIO(data), "ply", len(data)) is None
