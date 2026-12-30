from __future__ import annotations

from typing import Literal
from uuid import uuid4

from pydantic import (
    BaseModel,
    ConfigDict,
    FiniteFloat,
    model_validator,
)

Vec3 = tuple[float, float, float]
Interpolation = Literal["smoothstep", "linear", "hold"]


class BoundingBox(BaseModel):
    model_config = ConfigDict(extra="forbid")

    min: tuple[FiniteFloat, FiniteFloat, FiniteFloat]
    max: tuple[FiniteFloat, FiniteFloat, FiniteFloat]

    @model_validator(mode="after")
    def validate_order(self):
        if any(lower > upper for lower, upper in zip(self.min, self.max, strict=True)):
            raise ValueError("Bounding box min must not exceed max")
        return self


def new_id() -> str:
    return str(uuid4())


class FieldError(BaseModel):
    location: list[str | int]
    message: str
    type: str


class ErrorResponse(BaseModel):
    code: str
    detail: str
    field_errors: list[FieldError] | None = None
