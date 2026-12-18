"""A private message's rendered viewpoint, independent of any captured image."""

from typing import Literal

import numpy as np
from pydantic import BaseModel, ConfigDict, Field, FiniteFloat, model_validator

from camera_path.services.comment_annotations import MAX_RASTER_PIXELS, Matrix


class CommentSceneView(BaseModel):
    model_config = ConfigDict(extra="forbid")

    version: Literal[1]
    css_width: FiniteFloat = Field(gt=0, le=8192, strict=True)
    css_height: FiniteFloat = Field(gt=0, le=8192, strict=True)
    raster_width: int = Field(gt=0, le=4096, strict=True)
    raster_height: int = Field(gt=0, le=4096, strict=True)
    view_matrix: Matrix = Field(description="Column-major world-to-view matrix.")
    projection_matrix: Matrix = Field(description="Column-major view-to-clip matrix.")
    ndc_depth: Literal["minus_one_to_one", "zero_to_one"]

    @model_validator(mode="after")
    def check_replay(self):
        if self.raster_width * self.raster_height > MAX_RASTER_PIXELS:
            raise ValueError("Scene view raster exceeds 12 million pixels")
        for matrix in (self.view_matrix, self.projection_matrix):
            try:
                with np.errstate(over="ignore", invalid="ignore"):
                    inverse = np.linalg.inv(np.asarray(matrix).reshape((4, 4), order="F"))
                if not np.isfinite(inverse).all():
                    raise ValueError("Scene view matrices must have finite inverses")
            except np.linalg.LinAlgError as error:
                raise ValueError("Scene view matrices must be invertible") from error
        return self
