from math import inf

from camera_path.models import Anchor, AnchorUpdate


def test_saved_anchor_rehydrates_after_ordinary_lift_update():
    anchor = Anchor(label="Legacy anchor", surface_position=(0, 1e308, 0))
    update = AnchorUpdate(lift=1e308)
    updated = anchor.model_copy(update=update.model_dump(exclude_unset=True))

    saved = Anchor.model_validate_json(updated.model_dump_json())
    assert saved == updated
    assert saved.surface_position == (0, 1e308, 0)
    assert saved.lift == 1e308


def test_saved_anchor_retains_legacy_raw_coordinate_values():
    data = {"label": "Legacy anchor", "surface_position": (0, inf, 0)}
    assert Anchor.model_validate(data).surface_position == data["surface_position"]
