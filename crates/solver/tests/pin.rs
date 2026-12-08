//! Pins hold a node at a point for one solve, as the survey editor does while a node is dragged.

mod common;

use floorplan_solver::{solve, solve_pinned_json, solve_with, Measurements, Pin, SolveOptions};
use serde_json::{json, Value};

/// A node other than the origin, the first in file order.
fn free_node(m: &Measurements) -> String {
    let (_, floor) = m.floor();
    floor
        .nodes
        .keys()
        .find(|n| **n != m.origin)
        .unwrap()
        .clone()
}

#[test]
fn a_pinned_node_lands_on_its_pin_and_later_solves_ignore_it() {
    for (name, m) in common::examples() {
        let node = free_node(&m);
        let (at, _) = solve(&m).unwrap().node(&node).unwrap();
        let target = [at[0] + 0.5, at[1] - 0.3];
        let opt = SolveOptions {
            pins: vec![Pin {
                node: node.clone(),
                at: target,
                sigma: 1e-4,
            }],
            ..SolveOptions::default()
        };
        let pinned = solve_with(&m, &opt).unwrap();
        let (got, _) = pinned.node(&node).unwrap();
        let d = (got[0] - target[0]).hypot(got[1] - target[1]);
        assert!(d < 1e-3, "{name}: {node} lands {d} m from its pin");

        let again = solve(&m).unwrap().node(&node).unwrap().0;
        assert_eq!(again, at, "{name}: an unpinned solve is unchanged");
    }
}

#[test]
fn pins_arrive_as_json_and_bad_pins_are_refused() {
    for (name, m) in common::examples() {
        let text = serde_json::to_string(&m).unwrap();
        let node = free_node(&m);
        let (at, _) = solve(&m).unwrap().node(&node).unwrap();
        let target = [at[0] + 0.05, at[1] + 0.05];
        let pins = json!([{"node": node, "at": target, "sigma": 1e-4}]).to_string();
        let plan: Value = serde_json::from_str(&solve_pinned_json(&text, &pins).unwrap()).unwrap();
        let (fid, _) = m.floor();
        let got = &plan["floors"][fid]["nodes"][&node]["at"];
        let d = (got[0].as_f64().unwrap() - target[0]).hypot(got[1].as_f64().unwrap() - target[1]);
        assert!(d < 1e-3, "{name}: {node} lands {d} m from its pin");

        for bad in [
            json!([{"node": "not_a_node", "at": [0.0, 0.0], "sigma": 1e-4}]),
            json!([{"node": m.origin, "at": [1.0, 0.0], "sigma": 1e-4}]),
            json!([{"node": node, "at": [0.0, 0.0], "sigma": 0.0}]),
            json!([{"node": node, "at": [0.0, 0.0], "sigma": 1e-4, "extra": 1}]),
        ] {
            assert!(
                solve_pinned_json(&text, &bad.to_string()).is_err(),
                "{name}: {bad} is accepted"
            );
        }
    }
}
