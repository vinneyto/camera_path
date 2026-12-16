"""Non-geometric scene object descriptors shared by the API and editor."""

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, FiniteFloat, StrictBool, field_validator


class _LightSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    color: Annotated[str, Field(pattern=r"^#[0-9a-fA-F]{6}$")]
    intensity: Annotated[FiniteFloat, Field(ge=0)]


class AmbientSceneLight(_LightSettings):
    type: Literal["ambient"]


class PointSceneLight(_LightSettings):
    type: Literal["point"]
    cast_shadow: StrictBool


class DirectionalSceneLight(_LightSettings):
    type: Literal["directional"]
    cast_shadow: StrictBool
    direction: tuple[FiniteFloat, FiniteFloat, FiniteFloat]

    @field_validator("direction")
    @classmethod
    def require_direction(cls, value):
        if not any(value):
            raise ValueError("Light direction must be nonzero")
        return value


SceneLight = Annotated[
    AmbientSceneLight | PointSceneLight | DirectionalSceneLight,
    Field(discriminator="type"),
]
