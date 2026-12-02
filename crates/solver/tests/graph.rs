//! The centreline graph. The invariants run on every floor of every example under `examples/`;
//! the named junctions are the flat's, `examples/tenement-flat/measurements.json`.

mod common;

use floorplan_solver::graph::{self, Graph, MERGE};
use floorplan_solver::model::{Basis, Relation, RoomKind};
use floorplan_solver::{plan, solve, Measurements, Solution};

const FLAT: &str = include_str!("../../../examples/tenement-flat/measurements.json");

type P = [f64; 2];

/// Each example's measurements, solution, and the graph of each of its floors.
fn every_floor() -> Vec<(String, Measurements, Solution, Graph)> {
    let mut out = vec![];
    for (name, m) in common::examples() {
        for floor in m.floors.keys() {
            let sol = solve(&m).unwrap_or_else(|e| panic!("{name}: {e}"));
            let g = graph::build(&m, &sol, floor);
            out.push((format!("{name}/{floor}"), m.clone(), sol, g));
        }
    }
    out
}

fn flat() -> (Measurements, Solution, Graph) {
    let m = Measurements::from_json(FLAT).unwrap();
    let sol = solve(&m).unwrap();
    let floor = m.floors.keys().next().unwrap().clone();
    let g = graph::build(&m, &sol, &floor);
    (m, sol, g)
}

fn dist(a: P, b: P) -> f64 {
    (a[0] - b[0]).hypot(a[1] - b[1])
}

fn indoor(m: &Measurements, face: &str) -> bool {
    m.rooms[&m.faces[face].room].kind == RoomKind::Indoor
}

fn on_floor(m: &Measurements, g: &Graph, face: &str) -> bool {
    g.rooms.contains_key(&m.faces[face].room)
}

/// Asserts that each indoor `parallel_offset` pair on the graph's floor is exactly one wall, whose
/// id joins the two faces; returns the number of pairs.
fn pairs_are_one_wall(name: &str, m: &Measurements, g: &Graph) -> usize {
    let mut pairs = 0;
    for c in m.constraints.iter().filter(|c| c.basis != Basis::Candidate) {
        let Relation::ParallelOffset { faces, .. } = &c.relation else {
            continue;
        };
        if !faces.iter().all(|f| indoor(m, f) && on_floor(m, g, f)) {
            continue;
        }
        pairs += 1;
        let walls: Vec<&String> = g
            .walls
            .iter()
            .filter(|(_, w)| faces.iter().all(|f| w.faces.contains(f)))
            .map(|(id, _)| id)
            .collect();
        assert_eq!(walls.len(), 1, "{name}: {faces:?} share {walls:?}");
        let mut ids: Vec<&str> = walls[0].split("__").collect();
        ids.sort();
        let mut want: Vec<&str> = faces.iter().map(String::as_str).collect();
        want.sort();
        assert_eq!(ids, want, "{name}: {faces:?}");
    }
    pairs
}

#[test]
fn every_wall_pair_is_one_shared_wall() {
    for (name, m, _, g) in every_floor() {
        pairs_are_one_wall(&name, &m, &g);
    }
    let (m, _, g) = flat();
    assert_eq!(pairs_are_one_wall("flat", &m, &g), 14);
}

#[test]
fn no_two_nodes_lie_within_the_merge_distance() {
    for (name, _, _, g) in every_floor() {
        let nodes: Vec<(&String, &P)> = g.nodes.iter().collect();
        for (i, (a, p)) in nodes.iter().enumerate() {
            for (b, q) in &nodes[i + 1..] {
                let d = dist(**p, **q);
                assert!(d >= MERGE, "{name}: nodes {a} and {b} are {d} m apart");
            }
        }
    }
}

/// No node lies on a wall it does not end: a corner of one room that meets another room's wall
/// mid-way splits that wall.
#[test]
fn t_junctions_split_the_wall_they_meet() {
    for (name, _, _, g) in every_floor() {
        for (id, w) in &g.walls {
            let (a, b) = (g.nodes[&w.a], g.nodes[&w.b]);
            let len = dist(a, b);
            let d = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
            for (n, p) in &g.nodes {
                if *n == w.a || *n == w.b {
                    continue;
                }
                let q = [p[0] - a[0], p[1] - a[1]];
                let t = q[0] * d[0] + q[1] * d[1];
                let off = (d[0] * q[1] - d[1] * q[0]).abs();
                assert!(
                    !(t > 0.0 && t < len && off < MERGE),
                    "{name}: node {n} lies on wall {id}, {off} m off its centreline"
                );
            }
        }
    }
}

/// In the flat, the bedroom/hall partition meets the living room's south wall, and the living
/// room/office partition meets the hall's north wall.
#[test]
fn the_flat_splits_its_t_junctions() {
    let (_, _, g) = flat();
    for (face, walls) in [
        ("L_s", vec!["L_s__B_n", "L_s__H_n"]),
        ("H_n", vec!["L_s__H_n", "O_s__H_n", "S_s__H_n"]),
        ("W_n", vec!["H_s1__W_n", "C_s__W_n"]),
    ] {
        let mut got: Vec<&str> = g
            .walls
            .iter()
            .filter(|(_, w)| w.faces.iter().any(|f| f == face))
            .map(|(id, _)| id.as_str())
            .collect();
        got.sort();
        let mut want = walls.clone();
        want.sort();
        assert_eq!(got, want, "walls along {face}");
    }
}

#[test]
fn every_room_edge_is_a_wall() {
    for (name, _, _, g) in every_floor() {
        assert!(!g.rooms.is_empty(), "{name} has no rooms");
        for (room, ring) in &g.rooms {
            for i in 0..ring.len() {
                let (u, v) = (&ring[i], &ring[(i + 1) % ring.len()]);
                assert!(
                    g.wall_between(u, v).is_some(),
                    "{name}/{room}: no wall {u}-{v}"
                );
            }
            assert!(
                graph::ring_area(&g, ring) > 0.0,
                "{name}/{room} runs anticlockwise"
            );
        }
        for (id, w) in &g.walls {
            assert!(w.thickness > 0.0, "{name}: wall {id} has no thickness");
        }
    }
}

/// The balcony door's wall is the living room's own, at the exterior thickness; the stretch to
/// the office is the shared partition; the corner block between them is the office's north wall.
#[test]
fn the_living_room_west_wall_steps_at_the_office() {
    let (m, sol, g) = flat();
    let t = |name: &str| plan::param_value(&m, &sol, name).unwrap();
    let w = |id: &str| g.walls.get(id).unwrap_or_else(|| panic!("no wall {id}"));
    assert_eq!(w("L_w1").faces, ["L_w1"]);
    assert!((w("L_w1").thickness - t("t_ext")).abs() < 1e-12);
    assert_eq!(w("L_w2__O_e").faces, ["L_w2", "O_e"]);
    assert!((w("L_w2__O_e").thickness - t("t_int")).abs() < 1e-12);
    // The stub of the office's north wall runs from the end of L_w1 to the partition.
    let stub = w("O_n_2");
    let ends = [&stub.a, &stub.b];
    assert!(ends.contains(&&w("L_w1").a) || ends.contains(&&w("L_w1").b));
    assert!(ends.contains(&&w("L_w2__O_e").a) || ends.contains(&&w("L_w2__O_e").b));
    assert!(dist(g.nodes[&stub.a], g.nodes[&stub.b]) < t("t_ext") / 2.0);
    assert!(dist(g.nodes[&w("O_n").a], g.nodes[&w("O_n").b]) > 2.0);
}

/// Each room's area is its inner polygon's: the graph does not move the floor.
#[test]
fn room_areas_are_the_inner_polygons() {
    for (name, m) in common::examples() {
        let sol = solve(&m).unwrap();
        let out = plan::plan_json(&m, &sol);
        let mut seen = 0;
        for floor in out["floors"].as_array().unwrap() {
            for (id, r) in floor["rooms"].as_object().unwrap() {
                seen += 1;
                let poly: Vec<P> = m.rooms[id]
                    .corners
                    .iter()
                    .map(|c| sol.corner(c).unwrap())
                    .collect();
                let d = (r["area"].as_f64().unwrap() - plan::polygon_area(&poly)).abs();
                assert!(d < 1e-6, "{name}: area of {id} differs by {d} m2");
            }
        }
        let indoor = m.rooms.values().filter(|r| r.kind == RoomKind::Indoor);
        assert_eq!(seen, indoor.count(), "{name}");
    }
}

/// Each opening sits on a wall that carries its face, at the same place along the wall as along
/// the face.
#[test]
fn openings_keep_their_place_on_the_centreline() {
    for (name, m, sol, g) in every_floor() {
        for o in m.openings.iter().filter(|o| on_floor(&m, &g, &o.face)) {
            let p = graph::place_opening(&m, &sol, &g, o)
                .unwrap_or_else(|| panic!("{name}: {} unplaced", o.id));
            let w = &g.walls[&p.wall];
            assert!(w.faces.contains(&o.face), "{name}: {} on {}", o.id, p.wall);
            let f = &m.faces[&o.face];
            let other = if f.from == o.from { &f.to } else { &f.from };
            let (a, b) = (sol.corner(&o.from).unwrap(), sol.corner(other).unwrap());
            let u = [(b[0] - a[0]) / dist(a, b), (b[1] - a[1]) / dist(a, b)];
            let start = [
                a[0] + u[0] * o.offset.value.unwrap(),
                a[1] + u[1] * o.offset.value.unwrap(),
            ];
            let from = g.nodes[&p.from];
            let to = g.nodes[if w.a == p.from { &w.b } else { &w.a }];
            let len = dist(from, to);
            let v = [(to[0] - from[0]) / len, (to[1] - from[1]) / len];
            let placed = [from[0] + v[0] * p.offset, from[1] + v[1] * p.offset];
            let along = (placed[0] - start[0]) * u[0] + (placed[1] - start[1]) * u[1];
            assert!(
                along.abs() < 1e-3,
                "{name}: {} moved {along} m along its face",
                o.id
            );
            let width = o.width.value.unwrap();
            assert!(
                p.offset >= 0.0 && p.offset + width <= len + 1e-9,
                "{name}: {} runs off {}: offset {} width {width} length {len}",
                o.id,
                p.wall,
                p.offset
            );
        }
    }
}
