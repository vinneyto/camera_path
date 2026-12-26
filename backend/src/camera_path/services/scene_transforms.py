"""Local scene transforms and conversion of the library's existing placement defaults."""

import math
from collections.abc import Sequence
from fractions import Fraction
from typing import Annotated

import numpy as np
from pydantic import AfterValidator, Field, FiniteFloat


def normalize_quaternion(value: tuple[float, float, float, float]):
    # Scaling first also handles finite inputs whose unscaled norm would overflow.
    largest = max(abs(component) for component in value)
    if largest == 0:
        raise ValueError("Quaternion must be nonzero")
    scaled = tuple(component / largest for component in value)
    length = math.hypot(*scaled)
    return tuple(component / length for component in scaled)


def quaternion_from_euler_xyz(degrees: tuple[float, float, float]):
    x, y, z = (math.radians(angle) / 2 for angle in degrees)
    cx, cy, cz = math.cos(x), math.cos(y), math.cos(z)
    sx, sy, sz = math.sin(x), math.sin(y), math.sin(z)
    return normalize_quaternion(
        (
            sx * cy * cz + cx * sy * sz,
            cx * sy * cz - sx * cy * sz,
            cx * cy * sz + sx * sy * cz,
            cx * cy * cz - sx * sy * sz,
        )
    )


def transformed_offset(quaternion, scale, offset):
    """R(q) S offset, without computing or storing any scene world matrices."""
    x, y, z, w = quaternion
    vx, vy, vz = (offset[i] * scale[i] for i in range(3))
    return (
        (1 - 2 * (y * y + z * z)) * vx + 2 * (x * y - z * w) * vy + 2 * (x * z + y * w) * vz,
        2 * (x * y + z * w) * vx + (1 - 2 * (x * x + z * z)) * vy + 2 * (y * z - x * w) * vz,
        2 * (x * z - y * w) * vx + 2 * (y * z + x * w) * vy + (1 - 2 * (x * x + y * y)) * vz,
    )


def _exactly_singular(linear: np.ndarray) -> bool:
    # Use the exact rationals denoted by the binary64 inputs, not an LU pivot
    # or a rounded determinant: cancellation can make either nonzero at rank 2.
    a, b, c, d, e, f, g, h, i = (Fraction(value) for value in linear.ravel().tolist())
    return a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g) == 0


def _check_affine_inverse(matrix: np.ndarray) -> None:
    linear = matrix[:3, :3]
    if _exactly_singular(linear):
        raise ValueError("local_matrix must have an invertible linear transform")

    # Equilibrate independent input/output axes by powers of two before checking
    # conditioning. A wide range of axis scales is not, by itself, near dependence.
    # Compute both exponent offsets before scaling to avoid intermediate underflow.
    exponents = np.where(linear != 0, np.frexp(linear)[1], -4096)
    columns = exponents.max(axis=0)
    rows = (exponents - columns).max(axis=1)
    try:
        with np.errstate(over="ignore", invalid="ignore", under="ignore"):
            balanced = np.ldexp(linear, -rows[:, None] - columns)
            if not np.linalg.cond(balanced) < 1 / (64 * np.finfo(np.float64).eps):
                raise ValueError("local_matrix inverse is numerically unstable")
            inverse = np.ldexp(np.linalg.inv(balanced), -columns[:, None] - rows)
            offset = inverse @ matrix[:3, 3]
    except np.linalg.LinAlgError as error:
        raise ValueError("local_matrix inverse is numerically unstable") from error
    if not np.isfinite(inverse).all() or not np.isfinite(offset).all():
        raise ValueError("local_matrix inverse must be finite")


def affine_array(value: Sequence[float]) -> np.ndarray:
    """Read and validate a column-major affine matrix without decomposing it."""
    matrix = np.asarray(value, dtype=np.float64).reshape((4, 4), order="F")
    if not np.isfinite(matrix).all() or not np.array_equal(matrix[3], (0, 0, 0, 1)):
        raise ValueError("local_matrix must be finite and affine (last row [0, 0, 0, 1])")
    _check_affine_inverse(matrix)
    return matrix


def _validate_affine(value: tuple[float, ...]) -> tuple[float, ...]:
    affine_array(value)
    return value


AffineMatrix = Annotated[
    tuple[FiniteFloat, ...], Field(min_length=16, max_length=16), AfterValidator(_validate_affine)
]


def pack_affine(matrix: np.ndarray) -> tuple[float, ...]:
    return _validate_affine(tuple(matrix.ravel(order="F").tolist()))


def trs_matrix(position, quaternion, scale) -> np.ndarray:
    if not all(map(math.isfinite, (*position, *quaternion, *scale))) or min(scale) <= 0:
        raise ValueError("Invalid local TRS transform")
    rotation = normalize_quaternion(quaternion)
    matrix = np.eye(4)
    matrix[:3, :3] = np.array([transformed_offset(rotation, scale, axis) for axis in np.eye(3)]).T
    matrix[:3, 3] = position
    return matrix
