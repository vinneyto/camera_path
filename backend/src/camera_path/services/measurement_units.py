from math import isfinite
from typing import Literal

from camera_path.trajectory import GeometryError

# The project has no physical calibration. Asset/placement scales transform geometry;
# they do not establish a project-wide conversion from world units to metres.
METRES_PER_WORLD_UNIT = 1.0


def world_to_metric(value: float, *, dimension: Literal[1, 2]) -> float:
    """Convert a world length (1) or area (2) to nominal metres or square metres."""
    metric = value * METRES_PER_WORLD_UNIT**dimension
    if not isfinite(metric):
        raise GeometryError("Measurement exceeds the finite metric range")
    return metric
