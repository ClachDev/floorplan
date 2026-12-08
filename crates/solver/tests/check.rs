//! `check()` on variations of the synthetic example.

mod common;

use floorplan_solver::check::{Class, Want};
use floorplan_solver::{check, Measurements};
use serde_json::{json, Value};

fn base() -> Value {
    let path = common::repo().join("examples/three-room/measurements.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn parse(doc: &Value) -> Measurements {
    Measurements::from_json(&doc.to_string()).unwrap()
}

fn floor(doc: &mut Value) -> &mut Value {
    doc["floors"]
        .as_object_mut()
        .unwrap()
        .values_mut()
        .next()
        .unwrap()
}

#[test]
fn a_taped_side_is_measured() {
    let r = check(&parse(&base())).unwrap();
    assert!(r.complete);
    assert!(r
        .items
        .iter()
        .any(|i| i.class == Class::Measured && i.id.starts_with("side:")));
}

#[test]
fn removing_readings_makes_the_survey_incomplete_and_suggests_corner_readings() {
    let mut doc = base();
    let dims = doc["dimensions"].as_object_mut().unwrap();
    let keep: Vec<String> = dims.keys().skip(8).cloned().collect();
    dims.retain(|k, _| keep.contains(k));
    let r = check(&parse(&doc)).unwrap();
    assert!(!r.complete);
    assert!(r.counts.failing > 0);
    let first = &r.readings[0].reading;
    assert!(matches!(first.want, Want::Dimension { .. }), "{first:?}");
    assert!(!first.resolves.is_empty());
    // A suggestion spans two corners of one room.
    for step in &r.readings {
        if let Want::Dimension { from, to } = &step.reading.want {
            assert_eq!(from.room, to.room);
            assert_ne!(from.node, to.node);
        }
    }
}

#[test]
fn a_missing_opening_field_gets_a_direct_reading() {
    let mut doc = base();
    let f = floor(&mut doc);
    let (id, o) = f["openings"]
        .as_object_mut()
        .unwrap()
        .iter_mut()
        .next()
        .unwrap();
    let id = id.clone();
    o.as_object_mut().unwrap().remove("width");
    let r = check(&parse(&doc)).unwrap();
    let item = format!("opening:{id}.width");
    assert!(r.failing.contains(&item), "{:?}", r.failing);
    assert!(r.readings.iter().any(|s| matches!(&s.reading.want,
        Want::OpeningField { opening, field } if *opening == id && field == "width")));
}

#[test]
fn an_assumed_parameter_is_assumed() {
    let mut doc = base();
    doc["sources"]["guess"] = json!({"kind": "assumed", "sigma": 0.01});
    let p = doc["parameters"]
        .as_object()
        .unwrap()
        .keys()
        .next()
        .unwrap()
        .clone();
    doc["parameters"][&p]["source"] = json!("guess");
    let r = check(&parse(&doc)).unwrap();
    let it = r
        .items
        .iter()
        .find(|i| i.id == format!("parameter:{p}"))
        .unwrap();
    assert_eq!(it.class, Class::Assumed);
}

#[test]
fn sketch_and_plan_image_constraints_are_unverified_and_candidates_listed() {
    let mut doc = base();
    doc["sources"]["drawn"] = json!({"kind": "sketch", "sigma": 1.0});
    doc["constraints"][0]["source"] = json!("drawn");
    let c = doc["constraints"][1].clone();
    doc["constraints"].as_array_mut().unwrap().remove(1);
    doc["candidates"] = json!([c]);
    let r = check(&parse(&doc)).unwrap();
    assert_eq!(r.unverified.len(), 1);
    assert_eq!(r.unverified[0].index, 0);
    assert_eq!(r.candidates.len(), 1);
}

#[test]
fn a_closed_loop_no_room_names_is_listed() {
    let mut doc = base();
    let f = floor(&mut doc);
    let rooms = f["rooms"].as_object_mut().unwrap();
    let last = rooms.keys().next_back().unwrap().clone();
    rooms.shift_remove(&last);
    // The walls that bounded only the removed room now face nothing; that is not an error.
    for w in f["walls"].as_object_mut().unwrap().values_mut() {
        w.as_object_mut().unwrap().remove("beyond");
    }
    if let Some(o) = f["openings"].as_object_mut() {
        o.retain(|_, v| v["into"] != json!(last) && v["from"]["room"] != json!(last));
    }
    doc["dimensions"]
        .as_object_mut()
        .unwrap()
        .retain(|_, d| d["from"]["room"] != json!(last) && d["to"]["room"] != json!(last));
    let r = check(&parse(&doc)).unwrap();
    assert_eq!(r.unnamed_loops.len(), 1, "{:?}", r.unnamed_loops);
    assert!(r.unnamed_loops[0].area > 1.0);
}

/// Plan-image picks are off in the check solve; occupancy-map picks stay on.
#[test]
fn plan_image_picks_are_not_evidence() {
    let doc = base();
    let m = parse(&doc);
    let solved = floorplan_solver::plan::plan_json(&m, &floorplan_solver::solve(&m).unwrap());
    let mut p = vec![];
    for (rid, r) in solved["floors"]
        .as_object()
        .unwrap()
        .values()
        .next()
        .unwrap()["rooms"]
        .as_object()
        .unwrap()
    {
        let nodes = r["nodes"].as_array().unwrap();
        for (n, c) in nodes.iter().zip(r["inner"].as_array().unwrap()) {
            let px = [
                c[0].as_f64().unwrap() * 100.0,
                -c[1].as_f64().unwrap() * 100.0,
            ];
            p.push(json!({"at": {"room": rid, "node": n}, "px": px}));
        }
    }
    let mut doc = base();
    let dims = doc["dimensions"].as_object_mut().unwrap();
    let one = dims.keys().next().unwrap().clone();
    dims.retain(|k, _| *k == one);
    let tf = json!({"rotation_deg": 0, "scale": 0.01, "offset": [0, 0]});
    let classes = |doc: &Value| -> Vec<Class> {
        let r = check(&parse(doc)).unwrap();
        r.items
            .iter()
            .filter(|i| i.id.starts_with("side:"))
            .map(|i| i.class)
            .collect()
    };
    let without = classes(&doc);
    doc["sources"]["drawing"] = json!({"kind": "plan_image", "image": "p.png", "sigma": 0.002,
                                        "transform": tf, "picks": p});
    assert_eq!(classes(&doc), without);

    doc["sources"]["drawing"]["kind"] = json!("occupancy_map");
    let with = classes(&doc);
    let passing = |c: &[Class]| c.iter().filter(|c| **c != Class::Missing).count();
    assert_eq!(passing(&with), with.len(), "{with:?}");
    assert!(passing(&without) < without.len());
}
