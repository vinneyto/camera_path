from typing import Annotated

from pydantic import Field

Coordinate = Annotated[float, Field(strict=True, allow_inf_nan=False)]
WorldPoint = tuple[Coordinate, Coordinate, Coordinate]
Tint = Annotated[str, Field(pattern=r"^#[0-9a-fA-F]{6}$")]
