//! The centreline graph of the flat's survey, `data/measurements.json`.

use floorplan_solver::graph::{self, Graph, MERGE};
use floorplan_solver::model::{Basis, Relation, RoomKind};
use floorplan_solver::{plan, solve, Measurements, Solution};

const MEASUREMENTS: &str = include_str!("../../../data/measurements.json");

type P = [f64; 2];

fn setup() -> (Measurements, Solution, Graph) {
    let m = Measurements::from_json(MEASUREMENTS).unwrap();
    let sol = solve(&m).unwrap();
    let g = graph::build(&m, &sol, "main");
    (m, sol, g)
}

fn dist(a: P, b: P) -> f64 {
    (a[0] - b[0]).hypot(a[1] - b[1])
}

fn indoor(m: &Measurements, face: &str) -> bool {
    m.rooms[&m.faces[face].room].kind == RoomKind::Indoor
}

#[test]
fn every_wall_pair_is_one_shared_wall() {
    let (m, _, g) = setup();
    let mut pairs = 0;
    for c in m.constraints.iter().filter(|c| c.basis != Basis::Candidate) {
        let Relation::ParallelOffset { faces, .. } = &c.relation else {
            continue;
        };
        if !faces.iter().all(|f| indoor(&m, f)) {
            continue;
        }
        pairs += 1;
        let walls: Vec<&String> = g
            .walls
            .iter()
            .filter(|(_, w)| faces.iter().all(|f| w.faces.contains(f)))
            .map(|(id, _)| id)
            .collect();
        assert_eq!(walls.len(), 1, "{faces:?} share {walls:?}");
        let mut ids: Vec<&str> = walls[0].split("__").collect();
        ids.sort();
        let mut want: Vec<&str> = faces.iter().map(String::as_str).collect();
        want.sort();
        assert_eq!(ids, want, "{faces:?}");
    }
    assert_eq!(pairs, 14);
}

#[test]
fn no_two_nodes_lie_within_the_merge_distance() {
    let (_, _, g) = setup();
    let nodes: Vec<(&String, &P)> = g.nodes.iter().collect();
    for (i, (a, p)) in nodes.iter().enumerate() {
        for (b, q) in &nodes[i + 1..] {
            let d = dist(**p, **q);
            assert!(d >= MERGE, "nodes {a} and {b} are {d} m apart");
        }
    }
}

/// No node lies on a wall it does not end: a corner of one room that meets another room's wall
/// mid-way splits that wall.
#[test]
fn t_junctions_split_the_wall_they_meet() {
    let (_, _, g) = setup();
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
                "node {n} lies on wall {id}, {off} m off its centreline"
            );
        }
    }
    // The bedroom/hall partition meets the living room's south wall, and the living room/office
    // partition meets the hall's north wall.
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
    let (_, _, g) = setup();
    for (room, ring) in &g.rooms {
        for i in 0..ring.len() {
            let (u, v) = (&ring[i], &ring[(i + 1) % ring.len()]);
            assert!(g.wall_between(u, v).is_some(), "{room}: no wall {u}-{v}");
        }
        assert!(
            graph::ring_area(&g, ring) > 0.0,
            "{room} runs anticlockwise"
        );
    }
}

/// The balcony door's wall is the living room's own, at the exterior thickness; the stretch to
/// the office is the shared partition; the corner block between them is the office's north wall.
#[test]
fn the_living_room_west_wall_steps_at_the_office() {
    let (m, sol, g) = setup();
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
    let (m, sol, _) = setup();
    let out = plan::plan_json(&m, &sol);
    let rooms = out["floors"][0]["rooms"].as_object().unwrap();
    assert_eq!(
        rooms.len(),
        m.rooms
            .values()
            .filter(|r| r.kind == RoomKind::Indoor)
            .count()
    );
    for (id, r) in rooms {
        let poly: Vec<P> = m.rooms[id]
            .corners
            .iter()
            .map(|c| sol.corner(c).unwrap())
            .collect();
        let d = (r["area"].as_f64().unwrap() - plan::polygon_area(&poly)).abs();
        assert!(d < 1e-6, "area of {id} differs by {d} m2");
    }
}

/// Each opening sits on a wall that carries its face, at the same place along the wall as along
/// the face.
#[test]
fn openings_keep_their_place_on_the_centreline() {
    let (m, sol, g) = setup();
    for o in &m.openings {
        let p =
            graph::place_opening(&m, &sol, &g, o).unwrap_or_else(|| panic!("{} unplaced", o.id));
        let w = &g.walls[&p.wall];
        assert!(w.faces.contains(&o.face), "{} on {}", o.id, p.wall);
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
            "{} moved {along} m along its face",
            o.id
        );
        let width = o.width.value.unwrap();
        assert!(
            p.offset >= 0.0 && p.offset + width <= len + 1e-9,
            "{} runs off {}: offset {} width {width} length {len}",
            o.id,
            p.wall,
            p.offset
        );
    }
}
