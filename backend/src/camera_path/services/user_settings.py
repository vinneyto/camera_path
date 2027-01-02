from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StrictBool

from camera_path.persistence.records import EditorSettingsRecord, UserSettingsRecord
from camera_path.repositories.user_settings import UserSettingsRepository


class UserSettings(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    webgpu_tile_renderer: bool
    show_grid: bool
    gaussian_dpr: Literal["1x", "system"] = "1x"


class UserSettingsUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    # Defaults allow omitted PATCH fields; exclude_unset keeps them out of the write.
    webgpu_tile_renderer: StrictBool = False
    show_grid: StrictBool = True
    gaussian_dpr: Literal["1x", "system"] = "1x"


class UserSettingsService:
    def __init__(self, repository: UserSettingsRepository[UserSettingsRecord]) -> None:
        self.repository = repository

    async def get(self, user_id: str) -> UserSettings:
        record = await self.repository.get(user_id)
        return (
            UserSettings.model_validate(record)
            if record is not None
            else UserSettings(webgpu_tile_renderer=False, show_grid=True)
        )

    async def update(self, user_id: str, data: UserSettingsUpdate) -> UserSettings:
        record = await self.repository.update(user_id, data.model_dump(exclude_unset=True))
        return UserSettings.model_validate(record)


AccentColor = Annotated[str, Field(pattern=r"^#[0-9a-fA-F]{6}$")]


class EditorSettings(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    webgpu_tile_renderer: bool | None = None
    show_grid: bool | None = None
    gaussian_dpr: Literal["1x", "system"] | None = None
    accent_color: AccentColor | None = None
    invert_touch_camera_scroll: bool | None = None
    invert_wheel_camera_scroll: bool | None = None


class EditorSettingsUpdate(UserSettingsUpdate):
    accent_color: AccentColor = "#c57642"
    invert_touch_camera_scroll: StrictBool = False
    invert_wheel_camera_scroll: StrictBool = False


class EditorSettingsService:
    def __init__(self, repository: UserSettingsRepository[EditorSettingsRecord]) -> None:
        self.repository = repository

    async def get(self, user_id: str) -> EditorSettings:
        record = await self.repository.get(user_id)
        return EditorSettings.model_validate(record) if record is not None else EditorSettings()

    async def update(self, user_id: str, data: EditorSettingsUpdate) -> EditorSettings:
        changes = data.model_dump(exclude_unset=True)
        if not changes:
            return await self.get(user_id)
        record = await self.repository.update(user_id, changes)
        return EditorSettings.model_validate(record)
