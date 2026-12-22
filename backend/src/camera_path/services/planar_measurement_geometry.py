"""Validate and triangulate a single simple boundary in world coordinates."""

from collections.abc import Sequence
from dataclasses import dataclass
from fractions import Fraction
from math import dist, fsum, hypot, isfinite
from typing import TypeVar

_Scalar = TypeVar("_Scalar", float, Fraction)
_Vector3 = tuple[_Scalar, _Scalar, _Scalar]
Point3 = _Vector3[float]
Point2 = tuple[float, float]
Triangle = tuple[int, int, int]

MAX_PLANAR_RING_VERTICES = 128
PLANAR_RELATIVE_TOLERANCE = 1e-8
_RESOLUTION = 1e-12


@dataclass(frozen=True, slots=True)
class PlanarMeasurementGeometry:
    triangles: tuple[Triangle, ...]
    area_world_sq: float
    anchor: Point3


def measure_planar_ring(ring: Sequence[Point3]) -> PlanarMeasurementGeometry:
    """Measure an implicitly closed, ordered ring of 3–128 distinct world points.

    Use a local frame at the lexicographically first point. The extent is the
    greatest distance from that point; the reference plane contains that longest
    direction and the point farthest from its line. Each vertex must be no more
    than ``1e-8 * extent`` from the plane (no absolute world-unit allowance).
    In the projection, ``1e-12 * extent`` is the resolution for distinguishing
    vertices, boundary contacts and usable triangle altitudes. A straight-through
    vertex is allowed; spikes/backtracking, touching or crossing edges, holes,
    and materially non-planar rings are not supported.

    Projection is only used for topology. Triangle indices reference the input
    order and preserve its winding; vertices are not changed. The unsigned area
    is the sum of the 3D triangle areas in world units squared. The caller applies
    any linear unit scale squared. The world anchor is a centroid of a largest
    usable triangle whose rounded coordinates still project strictly inside the
    original outline, checked exactly in the reference plane.
    Invalid or numerically unresolved geometry raises ``ValueError``. The hard
    vertex cap bounds the all-pairs checks and worst-case cubic ear clipping.
    """
    if len(ring) < 3:
        raise ValueError("a planar ring needs at least 3 vertices")
    if len(ring) > MAX_PLANAR_RING_VERTICES:
        raise ValueError(f"a planar ring allows at most {MAX_PLANAR_RING_VERTICES} vertices")
    points = [_finite_point(point, index) for index, point in enumerate(ring)]
    if len(set(points)) != len(points):
        raise ValueError("a planar ring cannot contain repeated vertices (closure is implicit)")

    origin = min(points)
    offsets = [_subtract(point, origin) for point in points]
    extent = max(hypot(*offset) for offset in offsets)
    if not isfinite(extent):
        raise ValueError("ring extent is outside the finite float range")
    local = [(x / extent, y / extent, z / extent) for x, y, z in offsets]
    u, v, normal, plane_indices = _plane_basis(local)
    if any(abs(_dot(point, normal)) > PLANAR_RELATIVE_TOLERANCE for point in local):
        raise ValueError(f"ring is not planar within {PLANAR_RELATIVE_TOLERANCE:g} of its extent")

    flat = [(_dot(point, u), _dot(point, v)) for point in local]
    _validate_boundary(flat)
    triangles = _triangulate(flat)
    area = (
        0.5
        * fsum(
            hypot(*_cross(_subtract(local[j], local[i]), _subtract(local[k], local[i])))
            for i, j, k in triangles
        )
        * extent
        * extent
    )
    if not isfinite(area) or area <= 0:
        raise ValueError("ring area is outside the positive finite float range")
    anchor = _interior_anchor(triangles, flat, points, origin, plane_indices)
    return PlanarMeasurementGeometry(triangles=triangles, area_world_sq=area, anchor=anchor)


def _finite_point(point: Point3, index: int) -> Point3:
    try:
        x, y, z = point
        if all(isfinite(value) for value in (x, y, z)):
            return float(x), float(y), float(z)
    except (TypeError, ValueError, OverflowError):
        pass
    raise ValueError(f"ring vertex {index} must have three finite coordinates")


def _subtract(a: _Vector3[_Scalar], b: _Vector3[_Scalar]) -> _Vector3[_Scalar]:
    return a[0] - b[0], a[1] - b[1], a[2] - b[2]


def _dot(a: _Vector3[_Scalar], b: _Vector3[_Scalar]) -> _Scalar:
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def _cross(a: _Vector3[_Scalar], b: _Vector3[_Scalar]) -> _Vector3[_Scalar]:
    ax, ay, az = a
    bx, by, bz = b
    return ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx


def _plane_basis(points: Sequence[Point3]) -> tuple[Point3, Point3, Point3, tuple[int, int]]:
    # Compare coordinates to break ties independently of winding and ring start.
    first, u = max(enumerate(points), key=lambda item: (hypot(*item[1]), item[1]))
    ux, uy, uz = u
    length = hypot(*u)
    u = ux / length, uy / length, uz / length
    second, (nx, ny, nz) = max(
        ((index, _cross(u, point)) for index, point in enumerate(points)),
        key=lambda item: (hypot(*item[1]), item[1], points[item[0]]),
    )
    height = hypot(nx, ny, nz)
    if height <= _RESOLUTION:
        raise ValueError("ring is degenerate: vertices are collinear or nearly collinear")
    # The first cross can lose orthogonality through cancellation when the ring
    # is very thin. Rebuild the normal from the tangents after normalization.
    vx, vy, vz = _cross((nx, ny, nz), u)
    width = hypot(vx, vy, vz)
    v = vx / width, vy / width, vz / width
    return u, v, _cross(u, v), (first, second)


def _turn(a: Point2, b: Point2, c: Point2) -> float:
    return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])


def _in_bounds(p: Point2, a: Point2, b: Point2) -> bool:
    return (
        min(a[0], b[0]) - _RESOLUTION <= p[0] <= max(a[0], b[0]) + _RESOLUTION
        and min(a[1], b[1]) - _RESOLUTION <= p[1] <= max(a[1], b[1]) + _RESOLUTION
    )


def _edges_intersect(a: Point2, b: Point2, c: Point2, d: Point2) -> bool:
    ab_c, ab_d = _turn(a, b, c), _turn(a, b, d)
    cd_a, cd_b = _turn(c, d, a), _turn(c, d, b)
    if ab_c * ab_d < 0 and cd_a * cd_b < 0:
        return True
    ab_tol, cd_tol = _RESOLUTION * dist(a, b), _RESOLUTION * dist(c, d)
    return (
        (abs(ab_c) <= ab_tol and _in_bounds(c, a, b))
        or (abs(ab_d) <= ab_tol and _in_bounds(d, a, b))
        or (abs(cd_a) <= cd_tol and _in_bounds(a, c, d))
        or (abs(cd_b) <= cd_tol and _in_bounds(b, c, d))
    )


def _validate_boundary(points: Sequence[Point2]) -> None:
    count = len(points)
    for i, a in enumerate(points):
        for j in range(i + 1, count):
            if dist(a, points[j]) <= _RESOLUTION:
                raise ValueError(f"projected ring vertices {i} and {j} are too close")

    for i, b in enumerate(points):
        a, c = points[i - 1], points[(i + 1) % count]
        if abs(_turn(a, b, c)) <= _RESOLUTION * max(dist(a, b), dist(b, c)) and (
            (a[0] - b[0]) * (c[0] - b[0]) + (a[1] - b[1]) * (c[1] - b[1]) > 0
        ):
            raise ValueError(f"adjacent ring edges overlap at vertex {i}")
        for j in range(i + 2, count if i else count - 1):
            if _edges_intersect(b, c, points[j], points[(j + 1) % count]):
                raise ValueError(f"ring edges {i} and {j} intersect or overlap")


def _triangle_tolerances(a: Point2, b: Point2, c: Point2) -> tuple[float, float, float]:
    return _RESOLUTION * dist(a, b), _RESOLUTION * dist(b, c), _RESOLUTION * dist(c, a)


def _triangulate(points: Sequence[Point2]) -> tuple[Triangle, ...]:
    # Signed shoelace sum gives the input winding, not the output area.
    double_area = fsum(
        points[i - 1][0] * y - points[i - 1][1] * x for i, (x, y) in enumerate(points)
    )
    if double_area == 0:
        raise ValueError("ring is degenerate: area vanishes in projection")
    winding = 1 if double_area > 0 else -1
    remaining = list(range(len(points)))
    triangles = []
    while len(remaining) > 3:
        for index, j in enumerate(remaining):
            i, k = remaining[index - 1], remaining[(index + 1) % len(remaining)]
            a, b, c = points[i], points[j], points[k]
            ab_tol, bc_tol, ca_tol = _triangle_tolerances(a, b, c)
            if winding * _turn(a, b, c) <= max(ab_tol, bc_tol, ca_tol):
                continue
            # A vertex on the diagonal blocks the ear too, including a collinear
            # boundary vertex that must remain represented by its original index.
            if any(
                winding * _turn(a, b, points[m]) >= -ab_tol
                and winding * _turn(b, c, points[m]) >= -bc_tol
                and winding * _turn(c, a, points[m]) >= -ca_tol
                for m in remaining
                if m not in (i, j, k)
            ):
                continue
            triangles.append((i, j, k))
            del remaining[index]
            break
        else:
            raise ValueError("ring is degenerate: no usable ear found at numeric resolution")
    i, j, k = remaining
    a, b, c = points[i], points[j], points[k]
    if winding * _turn(a, b, c) <= max(_triangle_tolerances(a, b, c)):
        raise ValueError("ring is degenerate: last triangle is below numeric resolution")
    return (*triangles, (i, j, k))


def _exact_point(point: Point3) -> _Vector3[Fraction]:
    x, y, z = point
    return Fraction(x), Fraction(y), Fraction(z)


def _strictly_inside_outline(
    p: tuple[int, int], denominator: int, outline: Sequence[tuple[int, int]]
) -> bool:
    """Test p / denominator against an outline in integer coordinates."""
    x, y = p
    inside = False
    for i, (bx, end_y) in enumerate(outline):
        ax, start_y = outline[i - 1]
        ay, by = start_y * denominator, end_y * denominator
        if not min(ay, by) <= y <= max(ay, by):
            continue
        ax, bx = ax * denominator, bx * denominator
        turn = (bx - ax) * (y - ay) - (by - ay) * (x - ax)
        if turn == 0 and min(ax, bx) <= x <= max(ax, bx):
            return False
        # Use a half-open y interval at vertices and the turn sign to tell
        # which side of p the crossing lies on without dividing.
        if (ay > y) != (by > y) and (turn > 0) == (by > ay):
            inside = not inside
    return inside


def _interior_anchor(
    triangles: Sequence[Triangle],
    flat: Sequence[Point2],
    points: Sequence[Point3],
    origin: Point3,
    plane_indices: tuple[int, int],
) -> Point3:
    exact = [_exact_point(point) for point in points]
    ref = _exact_point(origin)
    first, second = plane_indices
    u, v = _subtract(exact[first], ref), _subtract(exact[second], ref)

    def project(p: _Vector3[Fraction]) -> tuple[Fraction, Fraction]:
        offset = _subtract(p, ref)
        return _dot(offset, u), _dot(offset, v)

    # Dot products with two independent in-plane vectors preserve the
    # projection's topology without normalizing or rounding the coordinates.
    projected = [project(p) for p in exact]
    # All projected coordinates are dyadic. Clear their power-of-two
    # denominators once so the per-edge checks use only integer arithmetic.
    scale = max(max(x.denominator, y.denominator) for x, y in projected)
    outline = [(int(x * scale), int(y * scale)) for x, y in projected]
    ranked = sorted(triangles, key=lambda t: abs(_turn(flat[t[0]], flat[t[1]], flat[t[2]])))
    for i, j, k in reversed(ranked):
        a, b, c = exact[i], exact[j], exact[k]
        x, y, z = (float((av + bv + cv) / 3) for av, bv, cv in zip(a, b, c, strict=True))
        anchor = x, y, z
        px, py = project(_exact_point(anchor))
        denominator = max(px.denominator, py.denominator)
        p = int(px * (denominator * scale)), int(py * (denominator * scale))
        if _strictly_inside_outline(p, denominator, outline):
            return anchor
    raise ValueError("ring has no representable interior anchor at world-coordinate precision")
