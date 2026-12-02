//! Validation rejects models the solver cannot build, on the parity model with one field changed.

use floorplan_solver::Measurements;
use serde_json::Value;

const MEASUREMENTS: &str = include_str!("fixtures/parity/measurements.json");

fn rejects(edit: impl FnOnce(&mut Value), message: &str) {
    let mut v: Value = serde_json::from_str(MEASUREMENTS).unwrap();
    edit(&mut v);
    let e = Measurements::from_json(&v.to_string())
        .err()
        .unwrap_or_else(|| panic!("accepted a model that should fail with: {message}"))
        .to_string();
    assert!(e.contains(message), "{e}");
}

fn plan_image(v: &mut Value) -> &mut Value {
    let refs = v["references"].as_object_mut().unwrap();
    refs.values_mut()
        .find(|r| r["kind"] == "plan_image")
        .unwrap()
}

#[test]
fn the_parity_model_is_valid() {
    Measurements::from_json(MEASUREMENTS).unwrap();
}

#[test]
fn an_origin_in_no_room_is_rejected() {
    rejects(
        |v| {
            v["sketch"]["loose"] = serde_json::json!([0.0, 0.0]);
            v["floors"]["main"]["origin"]["corner"] = "loose".into();
        },
        "corner loose is in no room",
    );
}

#[test]
fn a_room_on_an_unknown_floor_is_rejected() {
    rejects(
        |v| v["rooms"]["office"]["floor"] = "upstairs".into(),
        "room office: unknown floor upstairs",
    );
}

#[test]
fn a_second_floor_is_rejected_until_the_solve_handles_it() {
    rejects(
        |v| v["floors"]["upper"] = v["floors"]["main"].clone(),
        "2 floors: the solve handles exactly one floor",
    );
}

#[test]
fn a_distance_to_a_corner_in_no_room_is_rejected() {
    rejects(
        |v| {
            v["sketch"]["loose"] = serde_json::json!([0.0, 0.0]);
            let d = v["dimensions"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|d| d["kind"] == "distance")
                .unwrap();
            d["to"] = "loose".into();
        },
        "corner loose is in no room",
    );
}

#[test]
fn a_plan_image_needs_one_scale_anchor_per_axis() {
    rejects(
        |v| {
            let scale = plan_image(v)["scale"].as_array_mut().unwrap();
            scale.retain(|a| a["axis"] != "y");
        },
        "needs one x and one y scale anchor, or one for both axes; has 1 x, 0 y, 0 both",
    );
}

#[test]
fn a_zero_scale_anchor_is_rejected() {
    rejects(
        |v| plan_image(v)["scale"][0]["m"] = 0.0.into(),
        "scale anchor of 0 m",
    );
}

#[test]
fn a_source_must_be_defined() {
    rejects(
        |v| v["parameters"]["t_ext"]["source"] = "tap".into(),
        "parameter t_ext: source tap is neither in sources nor a reference",
    );
}

#[test]
fn an_opening_field_needs_a_param_or_a_source() {
    rejects(
        |v| {
            v["openings"][0]["width"]
                .as_object_mut()
                .unwrap()
                .remove("source");
        },
        "give either param or source",
    );
}

#[test]
fn units_other_than_metres_are_rejected() {
    rejects(|v| v["units"] = "ft".into(), "unknown variant `ft`");
}

#[test]
fn an_unknown_field_is_rejected() {
    rejects(|v| v["floor"] = "main".into(), "unknown field floor");
}

#[test]
fn an_unknown_field_in_a_constraint_is_rejected() {
    rejects(
        |v| v["constraints"][0]["sigmaa"] = 0.01.into(),
        "unknown field constraints[0].sigmaa",
    );
}

#[test]
fn an_unknown_field_in_a_reference_is_rejected() {
    rejects(
        |v| plan_image(v)["stated_aera"] = serde_json::json!({}),
        "unknown field references.home_report_2020.stated_aera",
    );
}

#[test]
fn a_false_flag_and_a_null_option_are_accepted() {
    let mut v: Value = serde_json::from_str(MEASUREMENTS).unwrap();
    v["parameters"]["t_ext"]["fixed"] = false.into();
    v["parameters"]["t_ext"]["note"] = Value::Null;
    Measurements::from_json(&v.to_string()).unwrap();
}

#[test]
fn an_outdoor_face_is_open() {
    rejects(
        |v| v["faces"]["Bal_e"]["kind"] = "exterior".into(),
        "face Bal_e: a face of outdoor room balcony must be open",
    );
}

#[test]
fn an_open_face_carries_no_wall() {
    rejects(
        |v| v["faces"]["Bal_w"]["thickness"] = "t_ext".into(),
        "face Bal_w: an open face carries no wall thickness",
    );
}

#[test]
fn an_offset_scale_needs_an_offset() {
    rejects(
        |v| {
            let c = v["constraints"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|c| c["offset_scale"].is_number())
                .unwrap();
            c.as_object_mut().unwrap().remove("offset");
        },
        "offset_scale without an offset",
    );
}

#[test]
fn an_angle_parameter_needs_degrees() {
    rejects(
        |v| {
            v["parameters"]["alpha"]
                .as_object_mut()
                .unwrap()
                .remove("unit");
        },
        "angle parameter alpha needs unit deg",
    );
}

#[test]
fn one_anchor_between_two_pixels_scales_both_axes() {
    let mut v: Value = serde_json::from_str(MEASUREMENTS).unwrap();
    plan_image(&mut v)["scale"] =
        serde_json::json!([{"axis": "both", "points": [[0.0, 0.0], [300.0, 400.0]], "m": 5.0}]);
    Measurements::from_json(&v.to_string()).unwrap();
}

#[test]
fn a_both_axes_anchor_beside_an_x_anchor_is_rejected() {
    rejects(
        |v| {
            let anchor =
                serde_json::json!({"axis": "both", "points": [[0.0, 0.0], [3.0, 4.0]], "m": 5.0});
            plan_image(v)["scale"].as_array_mut().unwrap().push(anchor);
        },
        "has 1 x, 1 y, 1 both",
    );
}

#[test]
fn a_scale_anchor_with_corners_and_points_is_rejected() {
    rejects(
        |v| plan_image(v)["scale"][0]["points"] = serde_json::json!([[0.0, 0.0], [3.0, 4.0]]),
        "a scale anchor gives either from and to, or points",
    );
}

#[test]
fn a_scale_anchor_over_no_pixels_is_rejected() {
    rejects(
        |v| {
            plan_image(v)["scale"] =
                serde_json::json!([{"axis": "both", "points": [[7.0, 7.0], [7.0, 7.0]], "m": 1.0}]);
        },
        "a scale anchor spans no pixels",
    );
}

#[test]
fn a_reading_carries_a_date() {
    let mut v: Value = serde_json::from_str(MEASUREMENTS).unwrap();
    v["dimensions"][0]["date"] = "2026-12-02T10:00:00Z".into();
    let m = Measurements::from_json(&v.to_string()).unwrap();
    assert_eq!(
        m.dimensions[0].date.as_deref(),
        Some("2026-12-02T10:00:00Z")
    );
}
