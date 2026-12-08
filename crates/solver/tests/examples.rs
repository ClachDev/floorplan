//! Every example under `examples/` matches the schema, solves within its fit, writes a plan with
//! the design's keys, and checks.

mod common;

use floorplan_solver::{check, fit, plan, solve};

#[test]
fn every_example_matches_the_schema() {
    let schema = common::schema();
    for (name, _) in common::examples() {
        let path = common::repo()
            .join("examples")
            .join(&name)
            .join("measurements.json");
        let doc: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let errors: Vec<String> = schema
            .iter_errors(&doc)
            .map(|e| format!("{}: {e}", e.instance_path()))
            .collect();
        assert!(errors.is_empty(), "{name}:\n{}", errors.join("\n"));
    }
}

#[test]
fn every_example_solves_within_its_fit() {
    for (name, m) in common::examples() {
        let sol = solve(&m).unwrap_or_else(|e| panic!("{name}: {e}"));
        let f = fit(&m, &sol);
        assert!(f.ok, "{name}: {f:?}");
        if let Some(c) = f.cost_per_dof {
            assert!(c <= 3.0, "{name}: {c} per degree of freedom");
        }
    }
}

#[test]
fn the_plan_has_the_design_keys() {
    for (name, m) in common::examples() {
        let sol = solve(&m).unwrap();
        let out = plan::plan_json(&m, &sol);
        let keys: Vec<&String> = out.as_object().unwrap().keys().collect();
        assert_eq!(
            keys,
            ["name", "parameters", "sources", "floors", "dimensions"],
            "{name}"
        );
        assert_eq!(
            out["parameters"].as_object().unwrap().len(),
            m.parameters.len(),
            "{name}"
        );
        assert_eq!(
            out["dimensions"].as_object().unwrap().len(),
            m.dimensions.len(),
            "{name}"
        );
        for (id, s) in out["sources"].as_object().unwrap() {
            assert!(m.sources[id].kind.is_image(), "{name}: {id}");
            for k in ["rotation_deg", "scale", "offset"] {
                assert!(s["transform"].get(k).is_some(), "{name}: {id} has no {k}");
            }
        }
        for (fid, f) in out["floors"].as_object().unwrap() {
            let mf = &m.floors[fid];
            assert_eq!(f["nodes"].as_object().unwrap().len(), mf.nodes.len());
            assert_eq!(f["walls"].as_object().unwrap().len(), mf.walls.len());
            assert_eq!(f["openings"].as_object().unwrap().len(), mf.openings.len());
            for (rid, r) in f["rooms"].as_object().unwrap() {
                let n = mf.rooms[rid].nodes.len();
                assert_eq!(r["inner"].as_array().unwrap().len(), n, "{name}: {rid}");
                assert_eq!(r["sides"].as_object().unwrap().len(), n, "{name}: {rid}");
                assert!(r["area"].as_f64().unwrap() > 0.0, "{name}: {rid}");
                for s in r["sides"].as_object().unwrap().values() {
                    for k in ["value", "sigma", "evidence"] {
                        assert!(s.get(k).is_some(), "{name}: {rid} side has no {k}");
                    }
                }
            }
            for (wid, w) in f["walls"].as_object().unwrap() {
                assert!(w["rooms"].as_array().unwrap().len() <= 2, "{name}: {wid}");
            }
        }
    }
}

#[test]
fn every_example_checks() {
    for (name, m) in common::examples() {
        let report = check(&m).unwrap_or_else(|e| panic!("{name}: {e}"));
        assert!(report.fit.ok, "{name}");
        assert_eq!(report.counts.failing, report.failing.len(), "{name}");
    }
}

/// The synthetic example is a complete tape survey with no image source and no angle parameter.
#[test]
fn the_synthetic_example_is_complete() {
    let (name, m) = common::examples()
        .into_iter()
        .find(|(n, _)| n == "three-room")
        .unwrap();
    assert!(m.sources.values().all(|s| !s.kind.is_image()), "{name}");
    let report = check(&m).unwrap();
    assert!(report.complete, "{name}: failing {:?}", report.failing);
    assert!(report.unnamed_loops.is_empty(), "{name}");
}
