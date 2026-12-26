"""Readiness checks for the ordered operations behind stored scene projections."""

import pytest

from camera_path.services.comment_scene_diffs import available_projection, operation_list
from camera_path.services.scene_diff_projection import ProjectedSceneChanges, StoredSceneProjection

PLACEMENT = "existing-placement"
SOURCE = "source-placement"


@pytest.mark.parametrize(
    "removal", ["delete_model", "ungroup_objects", "delete_light", "set_skybox"]
)
def test_projection_checks_authored_removals_when_final_delta_has_no_removal(removal):
    command = {"op": removal, "object_id": PLACEMENT}
    if removal == "set_skybox":
        command["asset"] = None
    operations = operation_list.validate_python(
        [command, {"op": "decompose_glb", "object_id": SOURCE}]
    )
    # Model the saved net delta separately from the ordered commands. The stored list
    # of final absences does not include placements whose IDs the final graph retains.
    stored = StoredSceneProjection(
        basis="same-basis",
        changes=ProjectedSceneChanges(upserts=[], removed_object_ids=[], required_files=[]),
    )

    assert available_projection(stored, 7, {PLACEMENT}, {}, None, operations) is None
    assert available_projection(stored, 7, {SOURCE}, {}, None, operations) is not None
