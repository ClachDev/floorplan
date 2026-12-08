//! The plan: the keys and containers of `measurements.json`, with solved values and the derived
//! rooms. Every id is the id in `measurements.json`. A solved value is `{value, sigma, evidence}`,
//! where `evidence` lists the sources of the readings that fix it directly.

use serde_json::{json, Map, Value};

use crate::model::*;
use crate::problem::ResidualOrigin;
use crate::solve::Solution;

fn solved(value: f64, sigma: Option<f64>, evidence: Vec<&str>) -> Value {
    let mut v = json!({"value": value});
    if let Some(s) = sigma {
        v["sigma"] = json!(s);
    }
    v["evidence"] = json!(evidence);
    v
}

/// Area of a polygon.
pub fn polygon_area(poly: &[[f64; 2]]) -> f64 {
    signed_area2(poly).abs() / 2.0
}

/// A parameter's solved value: estimated with its posterior sigma, held at `initial` without
/// one, or `None` when it has no value at all.
pub fn parameter(m: &Measurements, sol: &Solution, id: &str) -> Option<(f64, Option<f64>)> {
    let p = &m.parameters[id];
    let (v, col) = sol.param(m, id)?;
    let sigma = col.map(|c| sol.cov[(c, c)].max(0.0).sqrt() / p.scale());
    Some((v, sigma))
}

fn parameter_evidence<'m>(m: &'m Measurements, id: &str) -> Vec<&'m str> {
    m.parameters[id].source.as_deref().into_iter().collect()
}

/// Sources in file order that have a reading in `keep`.
fn ordered(m: &Measurements, keep: impl Fn(&str) -> bool) -> Vec<&str> {
    m.sources
        .keys()
        .map(String::as_str)
        .filter(|s| keep(s))
        .collect()
}

/// The sources that measure a room's side directly: a taped distance between its two corners, a
/// segment on its face, or picks at both of its ends.
fn side_evidence<'m>(
    m: &'m Measurements,
    sol: &Solution,
    face: &FaceRef,
    ends: [&str; 2],
) -> Vec<&'m str> {
    let corner = |n: &str| Corner {
        room: face.room.clone(),
        node: n.to_string(),
    };
    let (a, b) = (corner(ends[0]), corner(ends[1]));
    let mut used: Vec<&str> = Vec::new();
    for (o, _) in sol.residual_origins() {
        let src = match o {
            ResidualOrigin::Dimension(d) => {
                let d = &m.dimensions[d];
                let same = (d.from == a && d.to == b) || (d.from == b && d.to == a);
                if !same {
                    continue;
                }
                d.source.as_str()
            }
            ResidualOrigin::Segment { source, index } => {
                if m.sources[source].segments[*index].face != *face {
                    continue;
                }
                source.as_str()
            }
            _ => continue,
        };
        used.push(src);
    }
    for (id, s) in &m.sources {
        if sol.transform(id).is_none() {
            continue;
        }
        let picked = |n: &str| {
            s.picks
                .iter()
                .any(|p| p.at.node == n && p.at.room.as_ref().is_none_or(|r| *r == face.room))
        };
        if picked(ends[0]) && picked(ends[1]) {
            used.push(id);
        }
    }
    ordered(m, |s| used.contains(&s))
}

fn field_json(m: &Measurements, sol: &Solution, f: &Field) -> Option<Value> {
    match (&f.parameter, f.value, &f.source) {
        (Some(p), _, _) => {
            let (v, sigma) = parameter(m, sol, p)?;
            Some(solved(v, sigma, parameter_evidence(m, p)))
        }
        (None, Some(v), Some(src)) => {
            Some(solved(v, m.reading_sigma(f.sigma, src), vec![src.as_str()]))
        }
        _ => None,
    }
}

/// Builds the plan.
pub fn plan_json(m: &Measurements, sol: &Solution) -> Value {
    let parameters: Map<String, Value> = m
        .parameters
        .iter()
        .map(|(id, p)| {
            let mut v = match parameter(m, sol, id) {
                Some((value, sigma)) => solved(value, sigma, parameter_evidence(m, id)),
                None => json!({"evidence": parameter_evidence(m, id)}),
            };
            if let Some(u) = p.unit {
                v["unit"] = json!(u);
            }
            (id.clone(), v)
        })
        .collect();
    let sources: Map<String, Value> = m
        .sources
        .iter()
        .filter_map(|(id, s)| {
            let t = sol.transform(id).or(s.transform)?;
            Some((id.clone(), json!({"transform": t})))
        })
        .collect();
    let floors: Map<String, Value> = m
        .floors
        .iter()
        .map(|(id, f)| (id.clone(), floor_json(m, sol, f)))
        .collect();
    let dimensions: Map<String, Value> = m
        .dimensions
        .iter()
        .map(|(id, d)| {
            let (e, _) = sol.distance(&d.from, &d.to).unwrap();
            (id.clone(), json!({"residual": e.value - d.value}))
        })
        .collect();
    json!({
        "name": m.name,
        "parameters": parameters,
        "sources": sources,
        "floors": floors,
        "dimensions": dimensions,
    })
}

fn floor_json(m: &Measurements, sol: &Solution, floor: &Floor) -> Value {
    let sides = m.room_sides(floor).expect("validated");
    let nodes: Map<String, Value> = floor
        .nodes
        .keys()
        .map(|id| {
            let (at, sigma) = sol.node(id).unwrap();
            (id.clone(), json!({"at": at, "sigma": sigma}))
        })
        .collect();
    let walls: Map<String, Value> = floor
        .walls
        .iter()
        .map(|(id, w)| {
            let rooms: Vec<&str> = sides[id.as_str()].iter().map(|(r, _)| *r).collect();
            let mut v = json!({"nodes": w.nodes});
            if let Some(t) = &w.thickness {
                v["thickness"] = json!(t);
            }
            if let Some(k) = w.kind {
                v["kind"] = json!(k);
            }
            v["rooms"] = json!(rooms);
            if let Some(b) = w.beyond {
                v["beyond"] = json!(b);
            }
            (id.clone(), v)
        })
        .collect();
    let rooms: Map<String, Value> = floor
        .rooms
        .iter()
        .map(|(id, r)| {
            let inner = sol.inner(id).unwrap();
            let len = r.nodes.len();
            let mut room_sides = Map::new();
            for k in 0..len {
                let (a, b) = (&r.nodes[k], &r.nodes[(k + 1) % len]);
                let wall = wall_between(floor, a, b).unwrap();
                let face = FaceRef {
                    room: id.clone(),
                    wall: wall.clone(),
                };
                let (e, _) = sol.side(&face).unwrap();
                let ev = side_evidence(m, sol, &face, [a, b]);
                room_sides.insert(wall.clone(), solved(e.value, Some(e.sigma), ev));
            }
            let mut v = json!({"name": r.name, "kind": r.kind});
            if let Some(a) = &r.area_id {
                v["area_id"] = json!(a);
            }
            v["nodes"] = json!(r.nodes);
            v["inner"] = json!(inner);
            v["area"] = json!(polygon_area(&inner));
            v["sides"] = Value::Object(room_sides);
            (id.clone(), v)
        })
        .collect();
    let openings: Map<String, Value> = floor
        .openings
        .iter()
        .map(|(id, o)| {
            let mut v = json!({"wall": o.wall, "kind": o.kind, "from": o.from});
            for name in OPENING_FIELDS {
                if let Some(f) = o.field(name).and_then(|f| field_json(m, sol, f)) {
                    v[name] = f;
                }
            }
            if let Some(l) = o.leaves {
                v["leaves"] = json!(l);
            }
            if let Some(x) = o.motion {
                v["motion"] = json!(x);
            }
            if let Some(x) = &o.into {
                v["into"] = json!(x);
            }
            if let Some(x) = &o.hinge {
                v["hinge"] = json!(x);
            }
            (id.clone(), v)
        })
        .collect();
    let mut v = json!({"name": floor.name});
    if let Some(f) = &floor.floor_id {
        v["floor_id"] = json!(f);
    }
    v["elevation"] = json!(floor.elevation);
    v["height"] = json!(floor.height);
    v["nodes"] = Value::Object(nodes);
    v["walls"] = Value::Object(walls);
    v["rooms"] = Value::Object(rooms);
    v["openings"] = Value::Object(openings);
    v
}
