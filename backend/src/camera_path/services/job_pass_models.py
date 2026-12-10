"""Definitions and execution data for declarative jobs."""

from dataclasses import dataclass
from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
Prompt = Annotated[str, StringConstraints(min_length=1, max_length=16000, pattern=r"\S")]
PassId = Annotated[str, StringConstraints(pattern=r"^[A-Za-z][A-Za-z0-9_-]{0,63}$")]


class ContractModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class PassOutputRef(ContractModel):
    ref: str = Field(
        alias="$ref",
        pattern=r"^[A-Za-z][A-Za-z0-9_-]{0,63}\.[a-z][a-z0-9_]*$",
        description="An earlier pass ID followed by a dot and its declared output name.",
        examples=["chair_image.image"],
    )


class LibraryAssetRef(ContractModel):
    asset_id: UUID
    file_id: str | None = Field(default=None, min_length=1, max_length=128)


class ImageAssetRef(LibraryAssetRef):
    """A library reference to an image."""


class GaussianSplatAssetRef(LibraryAssetRef):
    """A library reference to a Gaussian splat model."""


class SceneObjectRef(ContractModel):
    scene_object_id: UUID


class PromptInput(ContractModel):
    prompt: Prompt


class ImageInput(ContractModel):
    image: ImageAssetRef | PassOutputRef = Field(
        description="A library image or a reference to an earlier image output."
    )


class EditImageInput(ImageInput, PromptInput):
    pass


class ReplaceAnchorInput(ContractModel):
    project_id: UUID
    anchor_id: UUID
    asset: GaussianSplatAssetRef | PassOutputRef = Field(
        description="A library 3DGS model or a reference to an earlier 3DGS model output."
    )


class PassDefinition(ContractModel):
    id: PassId


class AssetGeneratingPass(PassDefinition):
    asset_name: Name | None = Field(
        default=None,
        exclude_if=lambda name: name is None,
        description="Display name of the generated Library asset. Omit for the worker's default.",
    )


class GenerateImagePass(AssetGeneratingPass):
    """Generate an image from a text prompt."""

    type: Literal["generate_image"]
    input: PromptInput


class EditImagePass(AssetGeneratingPass):
    """Edit an existing image using a text prompt."""

    type: Literal["edit_image"]
    input: EditImageInput


class Generate3dgsPass(AssetGeneratingPass):
    """Generate a Gaussian splat model from a text prompt or image."""

    type: Literal["generate_3dgs"]
    input: PromptInput | ImageInput


class ReplaceAnchorPass(PassDefinition):
    """Replace a project anchor with an instance of a library model."""

    type: Literal["replace_anchor_with_asset"]
    input: ReplaceAnchorInput


JobPass = Annotated[
    GenerateImagePass | EditImagePass | Generate3dgsPass | ReplaceAnchorPass,
    Field(discriminator="type"),
]


@dataclass(frozen=True)
class Output:
    schema: type[LibraryAssetRef] | type[SceneObjectRef]
    multiple: bool = False

    def openapi(self, prefix: str = "#/components/schemas/") -> dict:
        value = {"$ref": f"{prefix}{self.schema.__name__}"}
        return {"type": "array", "items": value} if self.multiple else value


PASS_OUTPUTS = {
    GenerateImagePass: {"image": Output(ImageAssetRef)},
    EditImagePass: {"image": Output(ImageAssetRef)},
    Generate3dgsPass: {"model": Output(GaussianSplatAssetRef)},
    ReplaceAnchorPass: {"scene_object": Output(SceneObjectRef)},
}

REFERENCE_INPUTS = {
    EditImagePass: {"image": Output(ImageAssetRef)},
    Generate3dgsPass: {"image": Output(ImageAssetRef)},
    ReplaceAnchorPass: {"asset": Output(GaussianSplatAssetRef)},
}

JOB_DEFINITION_EXAMPLE = {
    "schema_version": 1,
    "passes": [
        {"id": "chair_image", "type": "generate_image", "input": {"prompt": "A wooden chair"}},
        {
            "id": "chair_model",
            "type": "generate_3dgs",
            "asset_name": "Wooden chair",
            "input": {"image": {"$ref": "chair_image.image"}},
        },
        {
            "id": "place_chair",
            "type": "replace_anchor_with_asset",
            "input": {
                "project_id": "eec4101d-6924-449d-8442-db73df24506f",
                "anchor_id": "e74ed6f4-934a-43a7-86f5-7dd161dd9757",
                "asset": {"$ref": "chair_model.model"},
            },
        },
    ],
}


class JobDefinition(ContractModel):
    project_id: UUID | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
        description="Project whose editor should show this job.",
    )
    schema_version: Literal[1] = 1
    passes: list[JobPass] = Field(
        max_length=100,
        description="Ordered passes. Each pass ID must be unique within the job.",
    )


class PassJobCreate(ContractModel):
    name: Name | None = None
    definition: JobDefinition


class PassError(ContractModel):
    code: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]
    message: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=1000)]


class PassFailure(ContractModel):
    error: PassError


class PassCompletion(ContractModel):
    model_config = ConfigDict(
        json_schema_extra={
            "examples": [
                {"outputs": {"image": [{"asset_id": "a0dc0846-b5a8-4933-9305-fa1514fdb9a7"}]}}
            ]
        }
    )

    outputs: dict[str, list[LibraryAssetRef] | SceneObjectRef]


class PassState(BaseModel):
    status: Literal["pending", "running", "succeeded", "failed"] = "pending"
    started_at: datetime | None = None
    completed_at: datetime | None = None
    outputs: dict[str, SceneObjectRef] = Field(default_factory=dict)
    error: PassError | None = None


class PassExecution(BaseModel):
    passes: dict[str, PassState]
    asset_bindings: dict[str, dict[str, list[LibraryAssetRef]]] = Field(default_factory=dict)

    def asset_ids(self) -> list[str]:
        return list(
            dict.fromkeys(
                str(ref.asset_id)
                for bindings in self.asset_bindings.values()
                for assets in bindings.values()
                for ref in assets
            )
        )
