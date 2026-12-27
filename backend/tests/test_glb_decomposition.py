import base64
import json
import math
import struct
from io import BytesIO

import numpy as np
import pytest
from PIL import Image

from camera_path.services.glb import validate_glb


def _decomposer():
    # Import during the test so the tests-first baseline reports failures, not collection errors.
    from camera_path.services import glb_decomposition

    return glb_decomposition


def _glb(document, binary, *, number_tokens=()):
    text = json.dumps(document, separators=(",", ":")).encode()
    for token in number_tokens:
        raw = token.encode("ascii")
        text = text.replace(b'"number:' + raw + b'"', raw)
    text += b" " * (-len(text) % 4)
    tail = b""
    if binary:
        binary += b"\x00" * (-len(binary) % 4)
        tail = struct.pack("<I4s", len(binary), b"BIN\x00") + binary
    return (
        struct.pack("<4sII", b"glTF", 2, 20 + len(text) + len(tail))
        + struct.pack("<I4s", len(text), b"JSON")
        + text
        + tail
    )


def _fixture(nodes, roots, **overrides):
    image = BytesIO()
    Image.new("RGB", (1, 1), (12, 151, 92)).save(image, format="PNG")
    png = image.getvalue()
    binary = (
        struct.pack("<9f", 0, 0, 0, 1, 0, 0, 0, 1, 0)
        + struct.pack("<6f", 0, 0, 1, 0, 0, 1)
        + struct.pack("<3H", 0, 1, 2)
        + b"\x00\x00"
        + png
    )
    document = {
        "asset": {"version": "2.0", "generator": "decomposition-test"},
        "scene": 0,
        "scenes": [{"name": "Exact scene", "nodes": roots, "extras": {"test": "☀"}}],
        "nodes": nodes,
        "buffers": [{"byteLength": len(binary)}],
        "bufferViews": [
            {"buffer": 0, "byteOffset": offset, "byteLength": length}
            for offset, length in [(0, 36), (36, 24), (60, 6), (68, len(png))]
        ],
        "accessors": [
            {
                "bufferView": 0,
                "componentType": 5126,
                "count": 3,
                "type": "VEC3",
                "min": [0, 0, 0],
                "max": [1, 1, 0],
            },
            {"bufferView": 1, "componentType": 5126, "count": 3, "type": "VEC2"},
            {"bufferView": 2, "componentType": 5123, "count": 3, "type": "SCALAR"},
        ],
        "images": [{"bufferView": 3, "mimeType": "image/png"}],
        "samplers": [{"magFilter": 9729, "minFilter": 9729}],
        "textures": [{"source": 0, "sampler": 0}],
        "materials": [{"pbrMetallicRoughness": {"baseColorTexture": {"index": 0}}}],
        "meshes": [
            {
                "primitives": [
                    {"attributes": {"POSITION": 0, "TEXCOORD_0": 1}, "indices": 2, "material": 0}
                ]
            }
        ],
        **overrides,
    }
    return document, binary


def _validate(data):
    return validate_glb(BytesIO(data), len(data))


def _bin_tail(data):
    json_size = struct.unpack_from("<I", data, 12)[0]
    return data[20 + json_size :]


def _sparse_fixture(index_type=5123):
    index_format = {5121: "B", 5123: "H", 5125: "I"}[index_type]
    indices = struct.pack(f"<3{index_format}", 0, 1, 2)
    values = struct.pack("<7f", 0, 1, 0, 0, 0, 1, 0)
    values_start = len(indices) + (-len(indices) % 4)
    binary = indices.ljust(values_start, b"\x00") + values + b"\x00" * 4
    document = {
        "asset": {"version": "2.0"},
        "scenes": [{"nodes": [0, 1]}],
        "nodes": [{"mesh": 0}, {"mesh": 0}],
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0}}]}],
        "buffers": [{"byteLength": len(binary)}],
        "bufferViews": [
            {"buffer": 0, "byteLength": len(indices)},
            {"buffer": 0, "byteOffset": values_start, "byteLength": len(values)},
        ],
        "accessors": [
            {
                "type": "VEC3",
                "componentType": 5126,
                "count": 3,
                "min": [0, 0, 0],
                "max": [1, 1, 0],
                "sparse": {
                    "count": 2,
                    "indices": {
                        "bufferView": 0,
                        "byteOffset": len(indices) // 3,
                        "componentType": index_type,
                    },
                    "values": {"bufferView": 1, "byteOffset": 4},
                },
            }
        ],
    }
    return document, binary


def _matrix(values):
    return np.array(values).reshape(4, 4, order="F")


def _local(node):
    if "matrix" in node:
        return _matrix(node["matrix"])
    matrix = np.eye(4)
    q = np.array(node.get("rotation", [0, 0, 0, 1]))
    v = q[:3]
    # Rotate the basis vectors independently via the quaternion cross-product identity.
    for i, basis in enumerate(np.eye(3)):
        rotated = basis + 2 * np.cross(v, np.cross(v, basis) + q[3] * basis)
        matrix[:3, i] = rotated * node.get("scale", [1, 1, 1])[i]
    matrix[:3, 3] = node.get("translation", [0, 0, 0])
    return matrix


def _meshes_by_node(document, scene_index=0):
    pending = [(index, np.eye(4)) for index in document["scenes"][scene_index]["nodes"]]
    meshes = {}
    while pending:
        index, parent = pending.pop()
        node = document["nodes"][index]
        world = parent @ _local(node)
        if "mesh" in node:
            meshes[index] = (node["mesh"], world)
        pending.extend((child, world) for child in node.get("children", []))
    return meshes


def _assert_partition(source, result):
    original = _validate(source)
    expected = _meshes_by_node(original, result.scene_index)
    actual = set()
    for part in result.parts:
        output = _validate(part.glb_bytes)
        assert output["scene"] == 0 and len(output["scenes"]) == 1
        assert len(output["nodes"]) == len(part.source_node_indices)
        for table in (
            "buffers",
            "bufferViews",
            "accessors",
            "meshes",
            "materials",
            "textures",
            "samplers",
            "images",
            "extensionsUsed",
            "extensionsRequired",
        ):
            assert output.get(table) == original.get(table)
        assert _bin_tail(part.glb_bytes) == _bin_tail(source)
        for node_index, (mesh, world) in _meshes_by_node(output).items():
            source_index = part.source_node_indices[node_index]
            assert source_index not in actual
            actual.add(source_index)
            original_mesh, original_world = expected[source_index]
            assert mesh == original_mesh
            np.testing.assert_allclose(_matrix(part.matrix) @ world, original_world, atol=1e-12)
    assert actual == expected.keys()


def test_top_level_parts_keep_whole_subtrees_and_exact_textured_instances():
    nodes = [
        {"mesh": 0, "name": "descendant", "translation": [0, 2, 3]},
        {"mesh": 0, "name": "duplicate", "translation": [6, 0, 0]},
        {"mesh": 0, "name": "other-scene"},
        {"name": "duplicate", "children": [0, 4], "translation": [1, 2, 3]},
        {"mesh": 0, "matrix": [2, 0, 0, 0, 0, 3, 0, 0, 0, 0, 1, 0, 0, -5, 0, 1]},
    ]
    source = _glb(*_fixture(nodes, [3, 1], scenes=[{"nodes": [3, 1]}, {"nodes": [2]}]))
    original = memoryview(source).tobytes()
    decompose = _decomposer().decompose_glb
    result = decompose(source)
    assert result.scene_index == 0 and result.wrapper_node_index is None
    assert [(p.kind, p.part_id, p.source_node_index) for p in result.parts] == [
        ("branch", "scene-0-node-3", 3),
        ("branch", "scene-0-node-1", 1),
    ]
    first, second = result.parts
    assert first.source_node_indices == (3, 0, 4) and second.source_node_indices == (1,)
    assert _validate(first.glb_bytes)["nodes"] == [
        {"name": "duplicate", "children": [1, 2]},
        nodes[0],
        nodes[4],
    ]
    assert _validate(second.glb_bytes)["nodes"] == [{"mesh": 0, "name": "duplicate"}]
    _assert_partition(source, result)
    assert source == original and result == decompose(source)


def test_wrapper_parts_keep_shear_in_placement_and_wrapper_mesh_in_residual():
    s = math.sqrt(0.5)
    nodes = [
        {"children": [1, 5], "translation": [10, 4, -2], "scale": [2, 3, 5]},
        {"mesh": 0, "children": [4, 2], "rotation": [0, 0, s, s], "name": "wrapper"},
        {
            "mesh": 0,
            "children": [3],
            "translation": [2, 0, 1],
            "rotation": [0.2, 0.4, 0, math.sqrt(0.8)],
        },
        {"mesh": 0, "translation": [0, 2, 1], "scale": [-2, 3, 4]},
        {"mesh": 0, "matrix": [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 0, 2, 9, 1]},
        {"mesh": 0, "translation": [1, 2, 3]},
        {"mesh": 0, "translation": [-1, -2, -3]},
    ]
    source = _glb(*_fixture(nodes, [6, 0]))
    result = _decomposer().decompose_glb(source, wrapper_node_index=1)
    assert result.wrapper_node_index == 1
    left, right, residual = result.parts
    assert left.source_node_indices == (4,) and right.source_node_indices == (2, 3)
    assert _validate(left.glb_bytes)["nodes"] == [{"mesh": 0}]
    assert _validate(right.glb_bytes)["nodes"] == [{"mesh": 0, "children": [1]}, nodes[3]]
    linear = _matrix(right.matrix)[:3, :3]
    assert abs((linear.T @ linear)[0, 1]) > 0.1  # Nonorthogonal axes: a TRS approximation fails.
    assert residual.kind == "residual" and residual.part_id == "scene-0-residual-1"
    assert residual.source_node_index is None and residual.source_node_indices == (6, 0, 1, 5)
    np.testing.assert_array_equal(_matrix(residual.matrix), np.eye(4))
    assert _validate(residual.glb_bytes)["nodes"][2] == {
        k: v for k, v in nodes[1].items() if k != "children"
    }
    _assert_partition(source, result)


def test_no_inferred_wrapper_and_no_residual_for_empty_remainder():
    source = _glb(*_fixture([{"children": [1, 2]}, {"mesh": 0}, {"mesh": 0}], [0]))
    converter = _decomposer()
    with pytest.raises(converter.GlbDecompositionError, match="at least two") as caught:
        converter.decompose_glb(source)
    assert caught.value.code == "no_split"
    with pytest.raises(converter.GlbDecompositionError, match="at least two") as caught:
        converter.decompose_glb(source, wrapper_node_index=2)
    assert caught.value.code == "no_split"
    result = converter.decompose_glb(source, wrapper_node_index=0)
    assert [p.kind for p in result.parts] == ["branch", "branch"]
    _assert_partition(source, result)


def test_explicit_nondefault_scene_is_validated_even_if_default_has_no_mesh():
    source = _glb(
        *_fixture(
            [{"name": "empty"}, {"mesh": 0}, {"mesh": 0}],
            [0],
            scenes=[{"nodes": [0]}, {"nodes": [2, 1]}],
        )
    )
    with pytest.raises(ValueError, match="must contain a mesh"):
        _validate(source)  # Ordinary Library admission remains unchanged.
    converter = _decomposer()
    with pytest.raises(converter.GlbDecompositionError) as caught:
        converter.decompose_glb(source)
    assert caught.value.code == "no_split"
    result = converter.decompose_glb(source, scene_index=1)
    assert [(p.part_id, p.source_node_index) for p in result.parts] == [
        ("scene-1-node-2", 2),
        ("scene-1-node-1", 1),
    ]
    assert all(_validate(p.glb_bytes)["nodes"] == [{"mesh": 0}] for p in result.parts)
    for selection in ({"scene_index": 3}, {"scene_index": True}, {"wrapper_node_index": 0}):
        with pytest.raises(converter.GlbDecompositionError) as caught:
            converter.decompose_glb(source, **({"scene_index": 1} | selection))
        assert caught.value.code == "invalid_selection"


def test_source_default_scene_and_static_gpu_instancing_with_data_uris():
    instancing = "EXT_mesh_gpu_instancing"
    nodes = [
        {"mesh": 0},
        {"mesh": 0, "extensions": {instancing: {"attributes": {"TRANSLATION": 0}}}},
    ]
    document, binary = _fixture(
        nodes,
        [0],
        scenes=[{"nodes": [0]}, {"nodes": [1, 0]}],
        scene=1,
        extensionsUsed=[instancing],
        extensionsRequired=[instancing],
    )
    document["buffers"][0]["uri"] = (
        "data:application/octet-stream;base64," + base64.b64encode(binary).decode()
    )
    source = _glb(document, b"")
    result = _decomposer().decompose_glb(source)
    assert result.scene_index == 1
    assert _validate(result.parts[0].glb_bytes)["nodes"] == [nodes[1]]
    _assert_partition(source, result)


@pytest.mark.parametrize("index_type", [5121, 5123, 5125])
def test_splits_tightly_packed_sparse_positions(index_type):
    document, binary = _sparse_fixture(index_type)
    if index_type == 5121:
        # Offsets omitted: skip the leading bytes in the views themselves instead.
        sparse = document["accessors"][0]["sparse"]
        for region, view in zip(
            (sparse["indices"], sparse["values"]), document["bufferViews"], strict=True
        ):
            prefix = region.pop("byteOffset")
            view["byteOffset"] = view.get("byteOffset", 0) + prefix
            view["byteLength"] -= prefix
    source = _glb(document, binary)
    result = _decomposer().decompose_glb(source)
    assert len(result.parts) == 2
    _assert_partition(source, result)


def _sparse_source_with_integer_spellings(notation):
    document, binary = _sparse_fixture()
    sparse = document["accessors"][0]["sparse"]
    sparse["count"] = "2.0" if notation == "decimal" else "20e-1"
    sparse["indices"].update(
        bufferView="0.0" if notation == "decimal" else "0e+0",
        byteOffset="2.0" if notation == "decimal" else "2E0",
        componentType="5123.0" if notation == "decimal" else "5.123e3",
    )
    sparse["values"].update(
        bufferView="1.0" if notation == "decimal" else "10e-1",
        byteOffset="4.0" if notation == "decimal" else "0.4e1",
    )
    tokens = set()
    for fields in (sparse["indices"], sparse["values"], sparse):
        for field, token in fields.items():
            if isinstance(token, str):
                tokens.add(token)
                fields[field] = f"number:{token}"
    return _glb(document, binary, number_tokens=tokens)


@pytest.mark.parametrize("notation", ["decimal", "exponent"])
def test_splits_sparse_positions_with_integer_number_spellings(notation):
    source = _sparse_source_with_integer_spellings(notation)
    source_accessor = _validate(source)["accessors"][0]
    decompose = _decomposer().decompose_glb
    result = decompose(source)
    assert len(result.parts) == 2
    assert result == decompose(source)
    _assert_partition(source, result)

    for part in result.parts:
        output = _validate(part.glb_bytes)
        accessor = output["accessors"][0]
        assert json.dumps(accessor) == json.dumps(source_accessor)
        region = accessor["sparse"]
        indices, values = (region[kind] for kind in ("indices", "values"))
        index_view, value_view = (
            output["bufferViews"][int(r["bufferView"])] for r in (indices, values)
        )
        index_start = index_view.get("byteOffset", 0) + int(indices["byteOffset"])
        value_start = value_view["byteOffset"] + int(values["byteOffset"])
        count = int(region["count"])
        bin_data = _bin_tail(part.glb_bytes)[8:]
        positions = np.zeros((accessor["count"], 3))
        positions[np.frombuffer(bin_data, dtype="<u2", count=count, offset=index_start)] = (
            np.frombuffer(bin_data, dtype="<f4", count=count * 3, offset=value_start).reshape(-1, 3)
        )
        np.testing.assert_array_equal(positions, [[0, 0, 0], [1, 0, 0], [0, 1, 0]])


@pytest.mark.parametrize(
    ("region", "field", "value", "detail"),
    [
        ("sparse", "count", 0, "count"),
        ("sparse", "count", True, "count"),
        ("sparse", "count", 2.5, "count"),
        ("sparse", "count", 4, "count"),
        ("indices", "componentType", 5122, "indices.*component type"),
        ("indices", "componentType", 5123.5, "indices.*component type"),
        ("indices", "bufferView", False, "indices.*buffer view"),
        ("values", "bufferView", 1.5, "values.*buffer view"),
        ("indices", "byteOffset", 2.5, "indices.*offset"),
        ("indices", "byteOffset", -2, "indices.*offset"),
        ("values", "byteOffset", False, "values.*offset"),
        ("indices", "byteOffset", 8, "indices.*beyond"),
        ("values", "byteOffset", 32, "values.*beyond"),
        ("indices-view", "byteLength", 5, "indices.*beyond"),
        ("values-view", "byteLength", 27, "values.*beyond"),
        ("indices", "byteOffset", 1, "indices.*alignment"),
        ("values", "byteOffset", 2, "values.*alignment"),
        ("indices-view", "byteOffset", 1, "indices.*alignment"),
        ("values-view", "byteOffset", 9, "values.*alignment"),
        ("indices-view", "byteStride", 4, "indices.*byteStride"),
        ("values-view", "byteStride", 12, "values.*byteStride"),
        ("indices-view", "target", 34963, "indices.*target"),
        ("values-view", "target", 34962, "values.*target"),
    ],
)
def test_rejects_malformed_sparse_storage_before_emitting(
    monkeypatch, region, field, value, detail
):
    document, binary = _sparse_fixture()
    sparse = document["accessors"][0]["sparse"]
    indices_view, values_view = document["bufferViews"]
    targets = {"sparse": sparse, **sparse, "indices-view": indices_view, "values-view": values_view}
    targets[region][field] = value
    source = _glb(document, binary)
    assert _validate(source) == document  # Ordinary two-argument Library validation is unchanged.

    converter = _decomposer()

    def no_emit(*args, **kwargs):
        pytest.fail("must reject before emitting any part")

    monkeypatch.setattr(converter, "_encode_glb", no_emit)
    with pytest.raises(converter.GlbDecompositionError, match=detail) as caught:
        converter.decompose_glb(source)
    assert caught.value.code == "invalid_glb"


@pytest.mark.parametrize(
    ("region", "field", "token", "detail"),
    [
        ("sparse", "count", "2.00000000000000001", "count"),
        ("indices", "bufferView", "1e-9999", "indices.*buffer view"),
        ("values", "byteOffset", "45e-1", "values.*offset"),
        ("indices", "byteOffset", "1e309", "finite"),
        ("indices", "byteOffset", "1e0", "indices.*alignment"),
        ("values", "byteOffset", "32.0", "values.*beyond"),
        ("values", "bufferView", "2e0", "values.*buffer view"),
    ],
)
def test_rejects_bad_sparse_number_spellings(region, field, token, detail):
    document, binary = _sparse_fixture()
    sparse = document["accessors"][0]["sparse"]
    (sparse if region == "sparse" else sparse[region])[field] = f"number:{token}"
    source = _glb(document, binary, number_tokens=[token])
    converter = _decomposer()
    with pytest.raises(converter.GlbDecompositionError, match=detail) as caught:
        converter.decompose_glb(source)
    assert caught.value.code == "invalid_glb"


def test_does_not_normalize_legacy_accessor_count():
    document, binary = _sparse_fixture()
    accessor = document["accessors"][0]
    accessor["count"] = accessor["sparse"]["count"] = "number:3e0"
    source = _glb(document, binary, number_tokens=["3e0"])
    with pytest.raises(ValueError, match="Invalid GLB accessor count"):
        _validate(source)
    converter = _decomposer()
    with pytest.raises(converter.GlbDecompositionError, match="Invalid GLB accessor count"):
        converter.decompose_glb(source)


@pytest.mark.parametrize(
    ("shape", "component_type", "values", "offset", "code", "detail"),
    [
        ("MAT2", 5123, struct.pack("<4H", 1, 2, 3, 4), 4, None, None),
        ("MAT2", 5123, struct.pack("<4H", 1, 2, 3, 4), 2, "invalid_glb", "alignment"),
        ("MAT2", 5121, b"\x01\x02\x00\x00\x03\x04", 0, "unsupported_feature", "matrix"),
        ("MAT3", 5126, struct.pack("<9f", *range(9)), 0, "unsupported_feature", "matrix"),
        ("MAT4", 5126, struct.pack("<16f", *range(16)), 0, "unsupported_feature", "matrix"),
    ],
)
def test_sparse_matrix_storage_matches_renderer_support(
    shape, component_type, values, offset, code, detail
):
    document, binary = _sparse_fixture()
    document["bufferViews"].append(
        {"buffer": 0, "byteOffset": len(binary), "byteLength": offset + len(values)}
    )
    document["accessors"].append(
        {
            "type": shape,
            "componentType": component_type,
            "count": 3,
            "sparse": {
                "count": 1,
                "indices": {"bufferView": 0, "componentType": 5123},
                "values": {"bufferView": 2, "byteOffset": offset},
            },
        }
    )
    document["meshes"][0]["primitives"][0]["attributes"]["_MATRIX"] = 1
    binary += bytes(offset) + values
    document["buffers"][0]["byteLength"] = len(binary)
    source = _glb(document, binary)
    assert _validate(source) == document
    converter = _decomposer()
    if code is None:
        _assert_partition(source, converter.decompose_glb(source))
    else:
        with pytest.raises(converter.GlbDecompositionError, match=detail) as caught:
            converter.decompose_glb(source)
        assert caught.value.code == code


@pytest.mark.parametrize(
    ("case", "code", "detail"),
    [
        ("external-image", "unsupported_feature", "embed"),
        ("external-buffer", "unsupported_feature", "embed"),
        ("animation", "unsupported_feature", "animations"),
        ("skin", "unsupported_feature", "skins"),
        ("morph", "unsupported_feature", "morph"),
        ("camera", "unsupported_feature", "cameras"),
        ("light", "unsupported_feature", "KHR_lights_punctual"),
        ("optional-extension", "unsupported_feature", "EXT_example"),
        ("required-extension", "unsupported_feature", "unsupported glTF extension"),
        ("actual-extension", "unsupported_feature", "EXT_example"),
        ("empty-branch", "unsupported_feature", "does not contain a mesh"),
        ("shared-node", "invalid_glb", "hierarchy"),
        ("orphan-cycle", "invalid_glb", "hierarchy"),
        ("bad-material", "invalid_glb", "material"),
        ("bad-texture", "invalid_glb", "texture"),
        ("bad-gpu-instance", "invalid_glb", "accessor"),
        ("mixed-transform", "invalid_glb", "transform"),
        ("sheared-local", "invalid_glb", "TRS"),
        ("truncated", "invalid_glb", "complete"),
        ("overflow", "invalid_glb", "finite"),
    ],
)
def test_rejects_unsupported_and_invalid_inputs(case, code, detail):
    instance = "EXT_mesh_gpu_instancing"
    document, binary = _fixture([{"mesh": 0}, {"mesh": 0}], [0, 1])
    first, second = document["nodes"]
    primitive = document["meshes"][0]["primitives"][0]
    identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
    if case == "external-image":
        document["images"] = [{"uri": "https://example.test/texture.png"}]
    elif case == "external-buffer":
        document["buffers"][0]["uri"] = "texture.bin"
    elif case == "animation":
        document["animations"] = [{}]
    elif case == "skin":
        document["skins"] = [{"joints": [1]}]
        first["skin"] = 0
    elif case == "morph":
        primitive["targets"] = [{"POSITION": 0}]
    elif case == "camera":
        document["cameras"] = [{"type": "perspective", "perspective": {"yfov": 1, "znear": 0.1}}]
        first["camera"] = 0
    elif case == "light":
        document["extensionsUsed"] = ["KHR_lights_punctual"]
    elif case == "optional-extension":
        document["extensionsUsed"] = ["EXT_example"]
    elif case == "required-extension":
        document["extensionsRequired"] = ["EXT_example"]
    elif case == "actual-extension":
        first["extensions"] = {"EXT_example": {"target": 1}}
    elif case == "empty-branch":
        first.pop("mesh")
    elif case == "shared-node":
        document["nodes"].append({"mesh": 0})
        first["children"] = second["children"] = [2]
    elif case == "orphan-cycle":
        document["nodes"].append({"children": [2]})
    elif case == "bad-material":
        primitive["material"] = 2
    elif case == "bad-texture":
        document["textures"][0]["source"] = 2
    elif case == "bad-gpu-instance":
        document["extensionsUsed"] = [instance]
        first["extensions"] = {instance: {"attributes": {"TRANSLATION": 99}}}
    elif case == "mixed-transform":
        first.update(matrix=identity, translation=[1, 2, 3])
    elif case == "sheared-local":
        identity[4] = 0.25
        first["matrix"] = identity
    elif case == "overflow":
        first.update(scale=[1e308, 1, 1], children=[2])
        document["nodes"].extend(
            [{"scale": [1e308, 1, 1], "children": [3, 4]}, {"mesh": 0}, {"mesh": 0}]
        )
    source = _glb(document, binary)
    if case == "truncated":
        source = source[:-1]
    selection = {"wrapper_node_index": 2} if case == "overflow" else {}
    converter = _decomposer()
    with pytest.raises(converter.GlbDecompositionError, match=detail) as caught:
        converter.decompose_glb(source, **selection)
    assert caught.value.code == code


@pytest.mark.parametrize(
    ("constant", "value", "detail"),
    [
        ("MAX_SOURCE_BYTES", 16, "source"),
        ("MAX_DECOMPOSITION_JSON_BYTES", 32, "JSON"),
        ("MAX_NODES", 1, "nodes"),
        ("MAX_PARTS", 1, "parts"),
        ("MAX_OUTPUT_BYTES", 64, "aggregate"),
        ("MAX_OUTPUT_BYTES", 1000, "aggregate"),
    ],
)
def test_limits_reject_before_constructing_glb_copies(monkeypatch, constant, value, detail):
    source = _glb(*_fixture([{"mesh": 0}, {"mesh": 0}], [0, 1]))
    converter = _decomposer()
    monkeypatch.setattr(converter, constant, value)

    def no_emit(*args, **kwargs):
        pytest.fail("must reject before emitting any part")

    monkeypatch.setattr(converter, "_encode_glb", no_emit)
    with pytest.raises(converter.GlbDecompositionError, match=detail) as caught:
        converter.decompose_glb(source)
    assert caught.value.code == "limit_exceeded"


def test_wrapper_own_mesh_alone_is_a_publishable_residual():
    nodes = [{"mesh": 0, "children": [1, 2], "scale": [2, 3, 5]}, {"mesh": 0}, {"mesh": 0}]
    source = _glb(*_fixture(nodes, [0]))
    result = _decomposer().decompose_glb(source, wrapper_node_index=0)
    assert _validate(result.parts[-1].glb_bytes)["nodes"] == [{"mesh": 0, "scale": [2, 3, 5]}]
    assert result.parts[-1].kind == "residual"
    _assert_partition(source, result)


def test_json_depth_is_bounded_even_in_extras(monkeypatch):
    nodes = [{"mesh": 0, "extras": {"nested": [[0]]}}, {"mesh": 0}]
    source = _glb(*_fixture(nodes, [0, 1]))
    converter = _decomposer()
    monkeypatch.setattr(converter, "MAX_JSON_DEPTH", 5)
    with pytest.raises(converter.GlbDecompositionError, match="nested too deeply") as caught:
        converter.decompose_glb(source)
    assert caught.value.code == "limit_exceeded"


def test_aggregate_limit_counts_json_padding_headers_and_repeated_bin(monkeypatch):
    source = _glb(*_fixture([{"mesh": 0}, {"mesh": 0, "name": "deliberate padding"}], [0, 1]))
    converter = _decomposer()
    expected = converter.decompose_glb(source)
    byte_count = sum(len(part.glb_bytes) for part in expected.parts)
    monkeypatch.setattr(converter, "MAX_OUTPUT_BYTES", byte_count)
    assert converter.decompose_glb(source) == expected
    monkeypatch.setattr(converter, "MAX_OUTPUT_BYTES", byte_count - 1)
    with pytest.raises(converter.GlbDecompositionError, match="aggregate") as caught:
        converter.decompose_glb(source)
    assert caught.value.code == "limit_exceeded"
