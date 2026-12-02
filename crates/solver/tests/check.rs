//! check() on a synthetic plan: two rooms side by side, front walls in line, a partition between.

use floorplan_solver::check::{Class, ItemKind};
use floorplan_solver::{check, Measurements};
use serde_json::{json, Value};

fn two_rooms() -> Value {
    let observed = |kind: &str, key: &str, v: Value| json!({"kind": kind, key: v, "basis": "observed", "source": "site"});
    let mut constraints: Vec<Value> = Vec::new();
    for f in ["A_n", "A_s", "B_n", "B_s"] {
        constraints.push(observed("horizontal", "face", json!(f)));
    }
    for f in ["A_e", "A_w", "B_e", "B_w"] {
        constraints.push(observed("vertical", "face", json!(f)));
    }
    constraints.push(observed("collinear", "faces", json!(["A_n", "B_n"])));
    let mut offset = observed("parallel_offset", "faces", json!(["A_e", "B_w"]));
    offset["thickness"] = json!("t_int");
    constraints.push(offset);
    let face = |from: &str, to: &str, room: &str, t: &str, kind: &str| json!({"from": from, "to": to, "room": room, "thickness": t, "kind": kind});
    let tape = |face: &str, v: f64| json!({"kind": "length", "face": face, "value": v, "sigma": 0.01, "source": "tape"});
    let taped = |v: f64| json!({"value": v, "source": "tape"});
    json!({
        "units": "m",
        "settings": {"complete_sigma": 0.05},
        "sources": {
            "tape": {"kind": "tape"}, "site": {"kind": "site"},
            "assumed": {"kind": "assumed"}, "unknown": {"kind": "unknown"}
        },
        "parameters": {
            "t_ext": {"prior": 0.3, "sigma": 0.005, "source": "tape"},
            "t_int": {"prior": 0.1, "sigma": 0.005, "source": "tape"},
            "ceiling": {"prior": 2.4, "sigma": 0.005, "source": "tape"}
        },
        "floors": {
            "main": {"name": "Main floor", "elevation": 0.0, "height": "ceiling", "origin": {"corner": "A_nw"}}
        },
        "sketch": {
            "A_nw": [0.0, 0.0], "A_ne": [3.9, 0.1], "A_se": [4.1, 2.9], "A_sw": [0.1, 3.1],
            "B_nw": [4.2, 0.0], "B_ne": [7.0, 0.1], "B_se": [7.2, 2.4], "B_sw": [4.0, 2.6]
        },
        "rooms": {
            "a": {"name": "Room A", "floor": "main", "kind": "indoor", "area_id": null, "corners": ["A_nw", "A_ne", "A_se", "A_sw"]},
            "b": {"name": "Room B", "floor": "main", "kind": "indoor", "area_id": null, "corners": ["B_nw", "B_ne", "B_se", "B_sw"]}
        },
        "faces": {
            "A_n": face("A_nw", "A_ne", "a", "t_ext", "exterior"),
            "A_e": face("A_ne", "A_se", "a", "t_int", "interior"),
            "A_s": face("A_se", "A_sw", "a", "t_ext", "exterior"),
            "A_w": face("A_sw", "A_nw", "a", "t_ext", "exterior"),
            "B_n": face("B_nw", "B_ne", "b", "t_ext", "exterior"),
            "B_e": face("B_ne", "B_se", "b", "t_ext", "exterior"),
            "B_s": face("B_se", "B_sw", "b", "t_ext", "exterior"),
            "B_w": face("B_sw", "B_nw", "b", "t_int", "interior")
        },
        "constraints": constraints,
        "dimensions": [tape("A_n", 4.0), tape("A_e", 3.0), tape("B_n", 3.0), tape("B_e", 2.5)],
        "openings": [{
            "id": "a.w1", "face": "A_n", "from": "A_nw", "kind": "window",
            "offset": taped(1.0), "width": taped(1.2), "height": taped(1.2), "sill": taped(0.9)
        }]
    })
}

fn measurements(v: &Value) -> Measurements {
    Measurements::from_json(&v.to_string()).unwrap()
}

#[test]
fn fully_taped_plan_is_complete() {
    let r = check(&measurements(&two_rooms())).unwrap();
    assert!(r.complete, "failing: {:?}", r.failing);
    assert!(r.readings.is_empty());
    let class = |id: &str| r.items.iter().find(|i| i.id == id).unwrap().class;
    assert_eq!(class("face:A_n"), Class::Measured);
    assert_eq!(class("face:A_s"), Class::Derived);
    assert_eq!(class("face:B_w"), Class::Derived);
    assert_eq!(class("parameter:t_int"), Class::Measured);
    assert_eq!(class("opening:a.w1.offset"), Class::Measured);
    assert!(r.unverified.is_empty());
}

#[test]
fn a_constraint_inferred_from_the_sketch_is_unverified() {
    let mut v = two_rooms();
    v["sources"]["sketch"] = json!({"kind": "sketch"});
    let inferred = json!({"kind": "collinear", "faces": ["A_s", "B_s"], "basis": "observed", "source": "sketch"});
    v["constraints"].as_array_mut().unwrap().push(inferred);
    let r = check(&measurements(&v)).unwrap();
    assert_eq!(r.unverified.len(), 1);
    assert_eq!(r.unverified[0].kind, "collinear");
    assert_eq!(r.unverified[0].source, "sketch");
}

#[test]
fn removing_a_length_fails_and_suggests_it() {
    let mut v = two_rooms();
    v["dimensions"]
        .as_array_mut()
        .unwrap()
        .retain(|d| d["face"] != "B_e");
    let r = check(&measurements(&v)).unwrap();
    assert!(!r.complete);
    assert_eq!(
        r.failing,
        vec!["face:B_e".to_string(), "face:B_w".to_string()]
    );
    let step = &r.readings[0];
    assert_eq!(step.reading.kind, ItemKind::FaceLength);
    assert_eq!(step.reading.target, "B_e");
    assert_eq!(
        step.reading.resolves,
        vec!["face:B_e".to_string(), "face:B_w".to_string()]
    );
    assert!(step.alternatives.iter().any(|a| a.target == "B_w"));
    assert_eq!(step.failing_after, 0);
    assert_eq!(r.readings.len(), 1);
}

#[test]
fn a_slip_in_a_reading_fails_the_fit() {
    let mut v = two_rooms();
    v["dimensions"].as_array_mut().unwrap().push(json!({
        "kind": "length", "face": "A_s", "value": 4.5, "sigma": 0.01, "source": "tape"
    }));
    let r = check(&measurements(&v)).unwrap();
    assert!(r.failing.is_empty());
    assert!(!r.fit.ok);
    assert!(!r.complete);
    let worst = &r.fit.worst[0].origin;
    assert!(
        worst.contains("length A_s") || worst.contains("length A_n"),
        "{worst}"
    );
}

#[test]
fn an_unknown_opening_field_gets_its_own_reading() {
    let mut v = two_rooms();
    v["openings"][0]["offset"] = json!({"value": 1.0, "source": "unknown"});
    let r = check(&measurements(&v)).unwrap();
    assert_eq!(r.failing, vec!["opening:a.w1.offset".to_string()]);
    assert_eq!(r.readings[0].reading.kind, ItemKind::OpeningField);
    assert_eq!(r.readings[0].reading.field.as_deref(), Some("offset"));
}

#[test]
fn a_loose_assumed_thickness_pushes_faces_over() {
    // With room B's width untaped, B's east wall sits a partition thickness from A's east wall;
    // an assumed thickness at 8 cm sigma pushes B_n and B_s over 5 cm.
    let mut v = two_rooms();
    v["dimensions"]
        .as_array_mut()
        .unwrap()
        .retain(|d| d["face"] != "B_n");
    v["dimensions"].as_array_mut().unwrap().push(json!({
        "kind": "distance", "from": "A_w", "to": "B_e", "value": 7.1, "sigma": 0.01, "source": "tape"
    }));
    v["parameters"]["t_int"] = json!({"prior": 0.1, "sigma": 0.08, "source": "assumed"});
    let r = check(&measurements(&v)).unwrap();
    let t = r.items.iter().find(|i| i.id == "parameter:t_int").unwrap();
    assert_eq!(t.class, Class::Assumed);
    assert!(!t.passing);
    assert_eq!(t.pushes, vec!["B_n".to_string(), "B_s".to_string()]);
    let first = &r.readings[0].reading;
    assert!(
        (first.kind == ItemKind::Parameter && first.target == "t_int")
            || first.target == "B_n"
            || first.target == "B_s",
        "first reading {first:?}"
    );
}
