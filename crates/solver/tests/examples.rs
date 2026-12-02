//! Every example under `examples/` solves within its fit, writes a plan.json with every
//! parameter and occupancy map by name, and checks.

mod common;

use floorplan_solver::model::Reference;
use floorplan_solver::{check, fit, plan, solve};

#[test]
fn every_example_solves_within_its_fit() {
    for (name, m) in common::examples() {
        let sol = solve(&m).unwrap_or_else(|e| panic!("{name}: {e}"));
        let f = fit(&m, &sol);
        assert!(
            f.ok,
            "{name}: cost {} over {} residuals",
            f.cost, f.residuals
        );
    }
}

#[test]
fn plan_json_names_every_parameter_and_occupancy_map() {
    for (name, m) in common::examples() {
        let sol = solve(&m).unwrap();
        let out = plan::plan_json(&m, &sol);
        let solved = &out["solve"];
        let keys: Vec<&String> = solved.as_object().unwrap().keys().collect();
        assert_eq!(
            keys,
            ["parameters", "references", "residuals", "fit"],
            "{name}"
        );
        let params = solved["parameters"].as_object().unwrap();
        assert_eq!(params.len(), m.parameters.len(), "{name}");
        for (p, v) in params {
            assert!(m.parameters.contains_key(p), "{name}: {p}");
            for k in ["unit", "value", "sigma", "estimated"] {
                assert!(v.get(k).is_some(), "{name}: {p} has no {k}");
            }
        }
        let maps = m
            .references
            .iter()
            .filter(|(_, r)| matches!(r, Reference::OccupancyMap(_)));
        let refs = solved["references"].as_object().unwrap();
        assert_eq!(refs.len(), maps.clone().count(), "{name}");
        for (id, _) in maps {
            let t = &refs[id];
            for k in ["phi_deg", "t", "scale"] {
                assert!(t.get(k).is_some(), "{name}: {id} has no {k}");
            }
        }
        for (f, face) in out["faces"].as_object().unwrap() {
            let dir = face["dir"].as_str().unwrap();
            assert!(
                ["horizontal", "vertical", "angle", "free"].contains(&dir),
                "{name}: {f} dir {dir}"
            );
            assert_eq!(dir == "angle", face.get("angle").is_some(), "{name}: {f}");
        }
    }
}

#[test]
fn every_example_checks() {
    for (name, m) in common::examples() {
        let report = check(&m).unwrap_or_else(|e| panic!("{name}: {e}"));
        assert!(report.fit.ok, "{name}");
    }
}

/// The synthetic example is a complete tape survey with no reference and no angle parameter.
#[test]
fn the_synthetic_example_is_complete() {
    let (name, m) = common::examples()
        .into_iter()
        .find(|(n, _)| n == "three-room")
        .unwrap();
    assert!(m.references.is_empty(), "{name}");
    let report = check(&m).unwrap();
    assert!(
        report.complete,
        "{name}: {} readings missing",
        report.counts.missing
    );
}
