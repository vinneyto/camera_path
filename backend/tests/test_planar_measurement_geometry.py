from collections import Counter
from fractions import Fraction
from math import cos, dist, inf, ldexp, nan, pi, sin, ulp

import pytest

from camera_path.services.planar_measurement_geometry import (
    MAX_PLANAR_RING_VERTICES,
    PlanarMeasurementGeometry,
    measure_planar_ring,
)

RECTANGLE = [(0, 0, 0), (3, 0, 0), (3, 3, 4), (0, 3, 4)]
NOTCH = [(0, 0), (5, 0), (5, 5), (4, 5), (4, 1), (1, 1), (1, 5), (0, 5)]


def _xy_ring(points):
    return [(x, y, 0) for x, y in points]


def _inclined(u, v):
    return (u, 0.6 * v, 0.8 * v)


def _rotate_and_translate(x, y, z):
    # Two rotations, then translation: not a permutation of the world axes.
    a, b = 0.6 * x - 0.8 * y, 0.8 * x + 0.6 * y
    return (1000.0 + a, -2000.0 + 0.8 * b - 0.6 * z, 3000.0 + 0.6 * b + 0.8 * z)


def _det(a, b, p):
    return (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])


def _inside_triangle(p, a, b, c):
    sides = (_det(a, b, p), _det(b, c, p), _det(c, a, p))
    return min(sides) > 0 or max(sides) < 0


def _inside_ring(p, ring):
    x, y = p
    inside = False
    for (ax, ay), (bx, by) in zip(ring, ring[1:] + ring[:1], strict=True):
        if (
            min(ax, bx) <= x <= max(ax, bx)
            and min(ay, by) <= y <= max(ay, by)
            and _det((ax, ay), (bx, by), p) == 0
        ):
            return False
        if (ay > y) != (by > y) and x < ax + (bx - ax) * (y - ay) / (by - ay):
            inside = not inside
    return inside


def _triangle_area(a, b, c):
    # Independent 3D area check (Heron's formula mixes all three world coordinates).
    ab, bc, ca = dist(a, b), dist(b, c), dist(c, a)
    s = (ab + bc + ca) / 2
    return (s * (s - ab) * (s - bc) * (s - ca)) ** 0.5


def _assert_triangulation(
    result: PlanarMeasurementGeometry, ring, flat_ring, expected_area, *, anchor_2d
):
    assert result.area_world_sq == pytest.approx(expected_area)
    assert len(result.triangles) == len(ring) - 2
    areas = []
    edges = Counter()
    winding = sum(
        _det((0, 0), a, b) for a, b in zip(flat_ring, flat_ring[1:] + flat_ring[:1], strict=True)
    )
    for triangle in result.triangles:
        i, j, k = triangle
        assert len(set(triangle)) == 3
        assert all(0 <= index < len(ring) for index in triangle)
        a, b, c = (flat_ring[index] for index in triangle)
        assert _det(a, b, c) * winding > 0
        areas.append(_triangle_area(ring[i], ring[j], ring[k]))
        edges.update((min(u, v), max(u, v)) for u, v in ((i, j), (j, k), (k, i)))

    assert all(area > 0 for area in areas)
    assert sum(areas) == pytest.approx(expected_area)
    outline = {(i, i + 1) for i in range(len(ring) - 1)} | {(0, len(ring) - 1)}
    assert {edge for edge, count in edges.items() if count == 1} == outline
    assert all(count in (1, 2) for count in edges.values())
    assert _inside_ring(anchor_2d, flat_ring)


@pytest.mark.parametrize("reverse", [False, True])
@pytest.mark.parametrize("frame", ["inclined", "vertical", "oblique"])
def test_inclined_rectangle_measures_15_in_either_winding_and_frame(frame, reverse):
    ring = RECTANGLE[::-1] if reverse else RECTANGLE[:]
    if frame == "vertical":
        ring = [(5.0, x + 10, 0.6 * y + 0.8 * z - 20) for x, y, z in ring]
    elif frame == "oblique":
        ring = [_rotate_and_translate(*point) for point in ring]
    result = measure_planar_ring(ring)
    assert result.area_world_sq == pytest.approx(15.0)
    assert len(result.triangles) == 2
    anchor_subareas = []
    for triangle in result.triangles:
        a, b, c = (ring[index] for index in triangle)
        assert _triangle_area(a, b, c) == pytest.approx(7.5)
        anchor_subareas.append(
            (
                _triangle_area(result.anchor, a, b),
                _triangle_area(result.anchor, b, c),
                _triangle_area(result.anchor, c, a),
            )
        )
    assert pytest.approx((2.5, 2.5, 2.5)) in anchor_subareas


@pytest.mark.parametrize("reverse", [False, True])
def test_concave_triangulation_leaves_notch_empty_and_anchor_strictly_inside(reverse):
    flat_ring = NOTCH[::-1] if reverse else NOTCH
    ring = [_inclined(*point) for point in flat_ring]
    result = measure_planar_ring(ring)
    x, y, z = result.anchor
    assert y / 0.6 == pytest.approx(z / 0.8)
    _assert_triangulation(result, ring, flat_ring, 13.0, anchor_2d=(x, y / 0.6))
    for triangle in result.triangles:
        a, b, c = (flat_ring[index] for index in triangle)
        assert not _inside_triangle((2.5, 3), a, b, c)
        assert _inside_ring(((a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3), flat_ring)


def test_straight_through_vertex_preserves_original_indices_and_boundary():
    flat_ring = [(0, 0), (1, 0), (2, 0), (2, 2), (0, 2)]
    ring = _xy_ring(flat_ring)
    result = measure_planar_ring(ring)
    _assert_triangulation(result, ring, flat_ring, 4.0, anchor_2d=result.anchor[:2])


def test_triangle_is_accepted_without_explicit_closing_vertex():
    result = measure_planar_ring(RECTANGLE[:3])
    assert result.triangles == ((0, 1, 2),)
    assert result.area_world_sq == pytest.approx(7.5)
    assert result.anchor == pytest.approx((2, 1, 4 / 3))


@pytest.mark.parametrize("scale", [1e-150, 1e-6, 1.0, 1e6, 1e150])
def test_scaling_changes_area_quadratically_without_changing_acceptance(scale):
    ring = [tuple(component * scale for component in point) for point in RECTANGLE]
    result = measure_planar_ring(ring)
    assert result.area_world_sq == pytest.approx(15 * scale * scale, rel=1e-12, abs=0)
    assert all(abs(component) <= 4 * scale for component in result.anchor)


def test_thin_but_resolvable_oblique_ring_is_not_mistaken_for_nonplanar():
    azimuth, elevation = 1 / 12, 3 / 11
    u = cos(azimuth) * cos(elevation), sin(azimuth) * cos(elevation), sin(elevation)
    v = -sin(azimuth), cos(azimuth), 0.0
    width = 1e-10
    ring = [
        tuple(x * p + y * q for p, q in zip(u, v, strict=True))
        for x, y in [(0, 0), (3, 0), (3, width), (0, width)]
    ]
    assert measure_planar_ring(ring).area_world_sq == pytest.approx(3 * width, rel=1e-5, abs=0)


@pytest.mark.parametrize("scale", [1e-6, 1.0, 1e6])
def test_planarity_tolerance_is_relative_to_ring_extent(scale):
    ring = [(0, 0, 0), (scale, 0, 0), (scale, scale, 0), (0, scale, 0)]
    inside = [*ring[:-1], (0, scale, scale * 1e-9)]
    outside = [*ring[:-1], (0, scale, scale * 1e-6)]
    assert measure_planar_ring(inside).area_world_sq == pytest.approx(scale * scale, abs=0)
    with pytest.raises(ValueError, match="not planar"):
        measure_planar_ring(outside)


@pytest.mark.parametrize(
    ("points", "error"),
    [
        ([(0, 0), (1, 0)], "at least 3"),
        ([(0, 0), (2, 0), (2, 2), (0, 0)], "repeated"),
        ([(0, 0), (2, 0), (2, 2), (2, 0), (0, 2)], "repeated"),
        ([(0, 0), (2, 0), (2, 0), (0, 2)], "repeated"),
        ([(0, 0), (1e-14, 0), (2, 0), (0, 2)], "too close"),
        ([(0, 0), (3, 0), (2, 0), (2, 2), (0, 2)], "overlap"),
        ([(0, 0), (4, 0), (4, 3), (3, 3), (3, 0), (1, 0), (1, 2), (0, 2)], "intersect"),
        ([(0, 0), (2, 2), (2, 0), (0, 2)], "intersect"),
        ([(0, 0), (5, 3), (4, 0), (0, 2)], "intersect"),
        ([(0, 0), (4, 0), (4, 4), (2, 0), (0, 4)], "intersect"),
        ([(0, 0), (2, 0), (1, 0)], "degenerate"),
        ([(0, 0), (1, 1e-14), (2, 0)], "degenerate"),
        ([(0, 0), (nan, 0), (0, 1)], "finite"),
        ([(0, 0), (1, 0), (0, inf)], "finite"),
        ([(0, 0), (1, -inf), (0, 1)], "finite"),
    ],
)
def test_rejects_invalid_boundary_without_repair(points, error):
    with pytest.raises(ValueError, match=error):
        measure_planar_ring(_xy_ring(points))


def test_rejects_vertices_that_collapse_only_after_projection():
    ring = [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0), (0, 0, 1e-10)]
    with pytest.raises(ValueError, match="too close"):
        measure_planar_ring(ring)


@pytest.mark.parametrize("scale", [1e-200, 1e200])
def test_rejects_area_outside_positive_finite_float_range(scale):
    with pytest.raises(ValueError, match="area.*range"):
        measure_planar_ring(_xy_ring([(0, 0), (scale, 0), (0, scale)]))


def test_rejects_polygon_without_a_representable_interior_anchor():
    x = 1e20
    x_next = x + ulp(x)
    ring = _xy_ring([(x, x), (x_next, x), (x_next, x_next), (x, x_next)])
    with pytest.raises(ValueError, match="interior anchor"):
        measure_planar_ring(ring)


@pytest.mark.parametrize("reverse", [False, True])
@pytest.mark.parametrize("start", range(5))
def test_rounded_anchor_can_lie_on_internal_diagonal(start, reverse):
    flat = [(0, 1), (0, 0), (1, 0), (1, 1), (2, 4)]
    if reverse:
        flat.reverse()
    flat = flat[start:] + flat[:start]
    base = 2**52
    ring = _xy_ring([(float(base + x), float(base + y)) for x, y in flat])

    # The only representable interior point falls on a triangulation seam
    # for some input orders, but it never lies on the original outline.
    result = measure_planar_ring(ring)
    assert result.anchor == (base + 1, base + 2, 0)
    anchor_2d = tuple(Fraction(value) - base for value in result.anchor[:2])
    _assert_triangulation(result, ring, flat, 2.5, anchor_2d=anchor_2d)


@pytest.mark.parametrize("reverse", [False, True])
@pytest.mark.parametrize("exponent", [-400, 0, 400])
def test_rounded_anchor_stays_strictly_inside_oblique_notch(exponent, reverse):
    flat = [(0, 0), (12, 0), (12, 5), (11, 5), (11, 1), (2, 1), (2, 5), (0, 5)]
    base = 2**52
    step = ldexp(1.0, exponent)

    def world(x, y):
        return (base + x) * step, (base + y) * step, (base + x + y) * step

    def strictly_inside(anchor):
        x, y, z = (Fraction(value) / Fraction(step) - base for value in anchor)
        # Exact orthogonal projection to z = x + y, independent of the geometry basis.
        correction = (z - x - y) / 3
        x, y = x + correction, y + correction
        return 0 < x < 12 and 0 < y < 5 and (y < 1 or x < 2 or x > 11)

    ring = [world(*point) for point in (flat[::-1] if reverse else flat)]
    assert not strictly_inside(world(8, 0))
    assert strictly_inside(world(1, 2))  # This is not a genuinely unrepresentable ring.
    assert strictly_inside(measure_planar_ring(ring).anchor)


def test_vertex_limit_is_enforced_before_geometry_work():
    limit = MAX_PLANAR_RING_VERTICES
    ring = [(cos(2 * pi * i / limit), sin(2 * pi * i / limit), 0) for i in range(limit)]
    result = measure_planar_ring(ring)
    assert len(result.triangles) == limit - 2
    assert result.area_world_sq == pytest.approx(limit * sin(2 * pi / limit) / 2)
    with pytest.raises(ValueError, match=f"at most {limit}"):
        measure_planar_ring(ring + [ring[0]])
