"""Validate and triangulate a single simple boundary in world coordinates."""

from collections.abc import Sequence
from dataclasses import dataclass
from math import dist, fsum, hypot, isfinite

Point3 = tuple[float, float, float]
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
    usable triangle whose rounded coordinates still project strictly inside it.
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
    u, v, normal = _plane_basis(local)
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
    anchor = _interior_anchor(triangles, flat, local, origin, extent, u, v)
    return PlanarMeasurementGeometry(triangles=triangles, area_world_sq=area, anchor=anchor)


def _finite_point(point: Point3, index: int) -> Point3:
    try:
        x, y, z = point
        if all(isfinite(value) for value in (x, y, z)):
            return float(x), float(y), float(z)
    except (TypeError, ValueError, OverflowError):
        pass
    raise ValueError(f"ring vertex {index} must have three finite coordinates")


def _subtract(a: Point3, b: Point3) -> Point3:
    return a[0] - b[0], a[1] - b[1], a[2] - b[2]


def _dot(a: Point3, b: Point3) -> float:
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def _cross(a: Point3, b: Point3) -> Point3:
    ax, ay, az = a
    bx, by, bz = b
    return ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx


def _plane_basis(points: Sequence[Point3]) -> tuple[Point3, Point3, Point3]:
    # Compare coordinates to break ties independently of winding and ring start.
    u = max(points, key=lambda p: (hypot(*p), p))
    ux, uy, uz = u
    length = hypot(*u)
    u = ux / length, uy / length, uz / length
    nx, ny, nz = max((_cross(u, p) for p in points), key=lambda n: (hypot(*n), n))
    height = hypot(nx, ny, nz)
    if height <= _RESOLUTION:
        raise ValueError("ring is degenerate: vertices are collinear or nearly collinear")
    # The first cross can lose orthogonality through cancellation when the ring
    # is very thin. Rebuild the normal from the tangents after normalization.
    vx, vy, vz = _cross((nx, ny, nz), u)
    width = hypot(vx, vy, vz)
    v = vx / width, vy / width, vz / width
    return u, v, _cross(u, v)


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


def _interior_anchor(
    triangles: Sequence[Triangle],
    flat: Sequence[Point2],
    local: Sequence[Point3],
    origin: Point3,
    extent: float,
    u: Point3,
    v: Point3,
) -> Point3:
    ranked = sorted(triangles, key=lambda t: abs(_turn(flat[t[0]], flat[t[1]], flat[t[2]])))
    for i, j, k in reversed(ranked):
        a, b, c = local[i], local[j], local[k]
        ox, oy, oz = origin
        anchor = (
            ox + (fsum((a[0], b[0], c[0])) / 3) * extent,
            oy + (fsum((a[1], b[1], c[1])) / 3) * extent,
            oz + (fsum((a[2], b[2], c[2])) / 3) * extent,
        )
        x, y, z = _subtract(anchor, origin)
        point = x / extent, y / extent, z / extent
        p = _dot(point, u), _dot(point, v)
        fa, fb, fc = flat[i], flat[j], flat[k]
        sides = _turn(fa, fb, p), _turn(fb, fc, p), _turn(fc, fa, p)
        if min(sides) > 0 or max(sides) < 0:
            return anchor
    raise ValueError("ring has no representable interior anchor at world-coordinate precision")
