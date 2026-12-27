"""Compatibility exports for shared scene transforms."""

from camera_path.scene_transforms import (
    AffineMatrix,
    affine_array,
    normalize_quaternion,
    pack_affine,
    quaternion_from_euler_xyz,
    transformed_offset,
    trs_matrix,
)

__all__ = [
    "AffineMatrix",
    "affine_array",
    "normalize_quaternion",
    "pack_affine",
    "quaternion_from_euler_xyz",
    "transformed_offset",
    "trs_matrix",
]
