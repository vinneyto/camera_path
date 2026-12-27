"""Project presentation values shared by direct writes and reviewed proposals."""

from typing import Annotated

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, StrictBool, with_config
from typing_extensions import TypedDict

RgbHex = Annotated[str, Field(pattern=r"^#[0-9a-fA-F]{6}$")]
Fraction = Annotated[float, Field(strict=True, ge=0, le=1, allow_inf_nan=False)]


def require_fields(values):
    if not values:
        raise ValueError("Provide at least one viewport appearance field")
    return values


@with_config(ConfigDict(extra="forbid", json_schema_extra={"minProperties": 1}))
class ViewportBackgroundChanges(TypedDict, total=False):
    light: RgbHex | None
    dark: RgbHex | None


@with_config(ConfigDict(extra="forbid", json_schema_extra={"minProperties": 1}))
class ViewportVignetteChanges(TypedDict, total=False):
    enabled: StrictBool
    size: Fraction
    intensity: Fraction
    softness: Fraction
    tint: RgbHex


ViewportBackgroundPatch = Annotated[ViewportBackgroundChanges, AfterValidator(require_fields)]
ViewportVignettePatch = Annotated[ViewportVignetteChanges, AfterValidator(require_fields)]


@with_config(ConfigDict(extra="forbid", json_schema_extra={"minProperties": 1}))
class ViewportAppearanceChanges(TypedDict, total=False):
    background: ViewportBackgroundPatch
    vignette: ViewportVignettePatch | None


ViewportAppearancePatch = Annotated[ViewportAppearanceChanges, AfterValidator(require_fields)]


class ViewportBackground(BaseModel):
    light: RgbHex | None = None
    dark: RgbHex | None = None


class ViewportVignette(BaseModel):
    enabled: StrictBool = False
    size: Fraction = 0.38
    intensity: Fraction = 0.22
    softness: Fraction = 1.0
    tint: RgbHex = "#3b2e25"


class ViewportAppearance(BaseModel):
    background: ViewportBackground = Field(default_factory=ViewportBackground)
    vignette: ViewportVignette = Field(default_factory=ViewportVignette)

    @classmethod
    def from_storage(cls, value: dict | None) -> "ViewportAppearance":
        return cls() if value is None else cls.model_validate(value)

    def with_changes(self, patch: ViewportAppearanceChanges) -> "ViewportAppearance":
        background = self.background.model_copy(update=patch.get("background", {}))
        vignette = self.vignette
        if "vignette" in patch:
            changes = patch["vignette"]
            vignette = (
                ViewportVignette() if changes is None else vignette.model_copy(update=changes)
            )
        return ViewportAppearance(background=background, vignette=vignette)

    def to_storage(self) -> dict | None:
        return None if self == ViewportAppearance() else self.model_dump(mode="json")
