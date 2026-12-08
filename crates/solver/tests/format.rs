//! The schema and the parser reject the same malformed files, and the parser rejects what the
//! schema cannot express.

mod common;

use floorplan_solver::Measurements;
use serde_json::{json, Value};

fn base() -> Value {
    let path = common::repo().join("examples/three-room/measurements.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn floor(doc: &mut Value) -> &mut Value {
    doc["floors"]
        .as_object_mut()
        .unwrap()
        .values_mut()
        .next()
        .unwrap()
}

fn first_wall(doc: &Value) -> String {
    let f = doc["floors"].as_object().unwrap().values().next().unwrap();
    f["walls"]
        .as_object()
        .unwrap()
        .keys()
        .next()
        .unwrap()
        .clone()
}

fn schema_rejects(doc: &Value) -> bool {
    !common::schema().is_valid(doc)
}

fn parser_error(doc: &Value) -> Option<String> {
    Measurements::from_json(&doc.to_string())
        .err()
        .map(|e| e.to_string())
}

#[test]
fn the_base_is_valid() {
    let doc = base();
    assert!(!schema_rejects(&doc));
    assert_eq!(parser_error(&doc), None);
}

#[test]
fn an_unknown_key_is_rejected() {
    for path in ["/settings", "/sources/tape", ""] {
        let mut doc = base();
        doc.pointer_mut(path).unwrap()["colour"] = json!("red");
        assert!(schema_rejects(&doc), "{path}");
        let e = parser_error(&doc).unwrap_or_else(|| panic!("{path}: parsed"));
        assert!(e.contains("colour"), "{path}: {e}");
    }
    let mut doc = base();
    let w = first_wall(&doc);
    floor(&mut doc)["walls"][&w]["height"] = json!(2.0);
    assert!(schema_rejects(&doc));
    assert!(parser_error(&doc).is_some());
}

#[test]
fn a_null_is_rejected() {
    let mut doc = base();
    doc["sources"]["tape"]["note"] = Value::Null;
    assert!(schema_rejects(&doc));
    let e = parser_error(&doc).unwrap();
    assert!(e.contains("null") && e.contains("sources"), "{e}");
}

#[test]
fn a_bad_id_is_rejected() {
    for bad in ["Tape", "2nd", "with-dash", ""] {
        let mut doc = base();
        let tape = doc["sources"]["tape"].take();
        doc["sources"]
            .as_object_mut()
            .unwrap()
            .insert(bad.into(), tape);
        assert!(schema_rejects(&doc), "{bad:?}");
        assert!(parser_error(&doc).is_some(), "{bad:?}");
    }
}

#[test]
fn a_repeated_constraint_is_rejected() {
    let mut doc = base();
    let first = doc["constraints"][0].clone();
    doc["constraints"]
        .as_array_mut()
        .unwrap()
        .push(first.clone());
    assert!(schema_rejects(&doc));
    assert!(parser_error(&doc).is_some());

    // The same kind on one wall with a different note: only the parser sees it.
    let mut doc = base();
    let mut again = first;
    again["note"] = json!("again");
    doc["constraints"].as_array_mut().unwrap().push(again);
    let e = parser_error(&doc).expect("parsed");
    assert!(e.contains("constraints"), "{e}");
}

#[test]
fn two_directions_on_one_wall_are_rejected() {
    let mut doc = base();
    let w = doc["constraints"][0]["wall"].clone();
    doc["constraints"]
        .as_array_mut()
        .unwrap()
        .push(json!({"kind": "vertical", "wall": w, "source": "site"}));
    assert!(parser_error(&doc).is_some());
}

#[test]
fn dangling_references_are_rejected() {
    let mut doc = base();
    doc["constraints"][0]["wall"] = json!("nowhere");
    assert!(parser_error(&doc).unwrap().contains("nowhere"));

    let mut doc = base();
    let d = doc["dimensions"]
        .as_object()
        .unwrap()
        .keys()
        .next()
        .unwrap()
        .clone();
    doc["dimensions"][&d]["from"]["node"] = json!("nowhere");
    assert!(parser_error(&doc).unwrap().contains("nowhere"));

    let mut doc = base();
    doc["origin"] = json!("nowhere");
    assert!(parser_error(&doc).is_some());
}

#[test]
fn a_virtual_wall_has_no_thickness() {
    let mut doc = base();
    let w = first_wall(&doc);
    floor(&mut doc)["walls"][&w]["kind"] = json!("virtual");
    assert!(schema_rejects(&doc));
    assert!(parser_error(&doc).is_some());
}

#[test]
fn a_room_must_follow_walls() {
    let mut doc = base();
    let f = floor(&mut doc);
    let room = f["rooms"]
        .as_object_mut()
        .unwrap()
        .values_mut()
        .next()
        .unwrap();
    room["nodes"].as_array_mut().unwrap().swap(0, 1);
    room["nodes"].as_array_mut().unwrap().swap(1, 2);
    assert!(parser_error(&doc).is_some());
}

#[test]
fn an_image_source_needs_its_image_transform_and_sigma() {
    let mut doc = base();
    doc["sources"]["photo"] = json!({"kind": "plan_image", "image": "p.jpg", "sigma": 0.05});
    assert!(schema_rejects(&doc));
    assert!(parser_error(&doc).is_some());
    doc["sources"]["photo"]["transform"] =
        json!({"rotation_deg": 0, "scale": 0.01, "offset": [0, 0]});
    assert!(!schema_rejects(&doc));
    assert_eq!(parser_error(&doc), None);

    doc["sources"]["tape"]["image"] = json!("t.jpg");
    assert!(schema_rejects(&doc));
    assert!(parser_error(&doc).is_some());
}

#[test]
fn one_floor_only() {
    let mut doc = base();
    doc["floors"]["upper"] = json!({"name": "Upper", "elevation": 3, "height": "storey_height",
                                    "nodes": {}, "walls": {}, "rooms": {}});
    assert!(!schema_rejects(&doc));
    assert!(parser_error(&doc).unwrap().contains("floor"));
}
