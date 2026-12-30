from __future__ import annotations

from math import isfinite
from typing import Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    field_validator,
    model_validator,
)

from camera_path.models.common import (
    Vec3,
    new_id,
)


class _AnchorFields(BaseModel):
    label: str = Field(min_length=1, max_length=64)
    surface_position: Vec3
    surface_normal: Vec3 = (0.0, 1.0, 0.0)
    lift: float = 0.0
    lift_axis: Literal["world_up", "surface_normal"] = "world_up"

    @field_validator("surface_normal")
    @classmethod
    def normal_must_be_nonzero(cls, value: Vec3) -> Vec3:
        if sum(component * component for component in value) < 1e-16:
            raise ValueError("surface_normal must be non-zero")
        return value


class AnchorCreate(_AnchorFields):
    # Authoring must be safe to preview. Do not apply these stricter checks to
    # saved rows, which can still be produced by the legacy anchor PATCH contract.
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    @model_validator(mode="after")
    def lifted_position_must_be_finite(self):
        axis = self.surface_normal if self.lift_axis == "surface_normal" else (0.0, 1.0, 0.0)
        if not all(
            isfinite(p + n * self.lift) for p, n in zip(self.surface_position, axis, strict=True)
        ):
            raise ValueError("The lifted anchor position must be finite")
        return self


class Anchor(_AnchorFields):
    id: str = Field(default_factory=new_id)


class AnchorUpdate(BaseModel):
    label: str | None = Field(default=None, min_length=1, max_length=64)
    surface_position: Vec3 | None = None
    surface_normal: Vec3 | None = None
    lift: float | None = None
    lift_axis: Literal["world_up", "surface_normal"] | None = None

    @field_validator("surface_normal")
    @classmethod
    def normal_must_be_nonzero(cls, value: Vec3 | None) -> Vec3 | None:
        if value is not None and sum(component * component for component in value) < 1e-16:
            raise ValueError("surface_normal must be non-zero")
        return value


class ScenePointCreate(BaseModel):
    label: str = Field(min_length=1, max_length=64)
    position: Vec3


class ScenePoint(ScenePointCreate):
    id: str = Field(default_factory=new_id)


class ScenePointUpdate(BaseModel):
    label: str | None = Field(default=None, min_length=1, max_length=64)
    position: Vec3 | None = None
