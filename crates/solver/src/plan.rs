//! `plan.json` v0: floors of shared centreline nodes, walls, rooms, openings and outdoor areas;
//! per-face lengths; and the solve's parameters and residuals.

use serde_json::{json, Map, Value};

use crate::graph::{self, Graph};
use crate::model::*;
use crate::problem::ResidualOrigin;
use crate::solve::Solution;

type P = [f64; 2];

fn sub(a: P, b: P) -> P {
    [a[0] - b[0], a[1] - b[1]]
}

fn line_normal(a: P, b: P) -> P {
    let d = sub(b, a);
    let l = d[0].hypot(d[1]);
    [-d[1] / l, d[0] / l]
}

/// Area of a polygon, positive when its corners run clockwise on the plan (x east, y south).
pub fn signed_area(poly: &[P]) -> f64 {
    let mut s = 0.0;
    for i in 0..poly.len() {
        let (p, q) = (poly[i], poly[(i + 1) % poly.len()]);
        s += p[0] * q[1] - p[1] * q[0];
    }
    s / 2.0
}

pub fn polygon_area(poly: &[P]) -> f64 {
    signed_area(poly).abs()
}

/// Solved value of a parameter in its own unit.
pub fn param_value(m: &Measurements, sol: &Solution, name: &str) -> Option<f64> {
    let p = m.parameters.get(name)?;
    sol.param(name).map(|(v, _)| v / p.scale())
}

fn thickness(m: &Measurements, sol: &Solution, face: &Face) -> f64 {
    face.thickness
        .as_deref()
        .and_then(|t| param_value(m, sol, t))
        .unwrap_or(0.0)
}

/// Direction class of a face: `horizontal`, `vertical`, `angle` (with the angle reference that
/// holds it, such as a parameter name or a parameter plus an offset in degrees), or `free`.
pub fn direction<'a>(m: &'a Measurements, face: &str) -> (&'static str, Option<&'a str>) {
    for c in m.constraints.iter().filter(|c| c.basis != Basis::Candidate) {
        match &c.relation {
            Relation::Horizontal { face: Some(f), .. } if f == face => return ("horizontal", None),
            Relation::Vertical { face: Some(f), .. } if f == face => return ("vertical", None),
            Relation::Angle { face: f, param } if f == face => return ("angle", Some(param)),
            _ => {}
        }
    }
    ("free", None)
}

/// Distance from a face's line to a corner, or to the midpoint of another face.
pub fn distance(m: &Measurements, sol: &Solution, from: &str, to: &str) -> f64 {
    let f = &m.faces[from];
    let (a1, a2) = (sol.corner(&f.from).unwrap(), sol.corner(&f.to).unwrap());
    let q = match m.faces.get(to) {
        Some(t) => {
            let (p, r) = (sol.corner(&t.from).unwrap(), sol.corner(&t.to).unwrap());
            [(p[0] + r[0]) / 2.0, (p[1] + r[1]) / 2.0]
        }
        None => sol.corner(to).unwrap(),
    };
    let n = line_normal(a1, a2);
    let w = sub(q, a1);
    (n[0] * w[0] + n[1] * w[1]).abs()
}

/// What measures a face directly, in the order the solve meets it: the source kind of a length
/// reading, `occupancy_map` for a lidar segment on the face, `plan_image` for a plan-image length.
fn evidence(m: &Measurements, sol: &Solution, face: &str) -> Vec<&'static str> {
    let mut out = Vec::new();
    for (origin, _) in sol.residual_origins() {
        let kind = match origin {
            ResidualOrigin::Dimension(i) => {
                let d = &m.dimensions[*i];
                match (&d.target, m.evidence(&d.source)) {
                    (DimTarget::Length { face: f }, Some(Evidence::Source(k))) if f == face => {
                        k.as_str()
                    }
                    _ => continue,
                }
            }
            ResidualOrigin::Segment { reference, index } => match &m.references[reference] {
                Reference::OccupancyMap(om) if om.segments[*index].face == face => "occupancy_map",
                _ => continue,
            },
            ResidualOrigin::PlanLength { face: f, .. } if f == face => "plan_image",
            _ => continue,
        };
        if !out.contains(&kind) {
            out.push(kind);
        }
    }
    out
}

fn taped_length(m: &Measurements, face: &str) -> Option<f64> {
    m.dimensions.iter().find_map(|d| match &d.target {
        DimTarget::Length { face: f } if f == face => Some(d.value),
        _ => None,
    })
}

/// Builds `plan.json` v0.
pub fn plan_json(m: &Measurements, sol: &Solution) -> Value {
    let floors: Vec<Value> = m
        .floors
        .iter()
        .map(|(id, floor)| floor_json(m, sol, id, floor))
        .collect();
    json!({
        "units": "m",
        "frame": {"x": "plan east", "y": "plan south", "north_deg": null},
        "floors": floors,
        "faces": faces_json(m, sol),
        "solve": solve_json(m, sol),
    })
}

fn floor_json(m: &Measurements, sol: &Solution, id: &str, floor: &Floor) -> Value {
    let g = graph::build(m, sol, id);
    let nodes: Map<String, Value> = g.nodes.iter().map(|(n, p)| (n.clone(), json!(p))).collect();
    let walls: Map<String, Value> = g
        .walls
        .iter()
        .map(|(w, wall)| {
            let v = json!({
                "a": wall.a,
                "b": wall.b,
                "thickness": wall.thickness,
                "kind": wall.kind,
                "faces": wall.faces,
            });
            (w.clone(), v)
        })
        .collect();
    let areas = m.references.values().find_map(|r| match r {
        Reference::PlanImage(p) => Some(&p.areas),
        _ => None,
    });
    let rooms: Map<String, Value> = g
        .rooms
        .iter()
        .map(|(rid, ring)| {
            let r = &m.rooms[rid];
            let inner: Vec<P> = r.corners.iter().map(|c| sol.corner(c).unwrap()).collect();
            let v = json!({
                "name": r.name,
                "area_id": r.area_id,
                "nodes": ring,
                "inner": inner,
                "area": polygon_area(&inner),
                "image_area": areas.and_then(|a| a.get(rid)),
            });
            (rid.clone(), v)
        })
        .collect();
    let outdoor: Vec<Value> = m
        .rooms
        .iter()
        .filter(|(_, r)| r.kind == RoomKind::Outdoor && r.floor == id)
        .map(|(rid, r)| {
            let points: Vec<P> = r.corners.iter().map(|c| sol.corner(c).unwrap()).collect();
            json!({"id": rid, "name": r.name, "points": points, "area": polygon_area(&points)})
        })
        .collect();
    json!({
        "id": id,
        "name": floor.name,
        "elevation": floor.elevation,
        "height": param_value(m, sol, &floor.height),
        "nodes": nodes,
        "walls": walls,
        "rooms": rooms,
        "openings": openings_json(m, sol, &g, id),
        "outdoor": outdoor,
    })
}

/// Each opening on the floor, on its centreline wall. A field read from a parameter takes the
/// parameter's solved value, and its source is `param:<name>`.
fn openings_json(m: &Measurements, sol: &Solution, g: &Graph, floor: &str) -> Vec<Value> {
    let value = |f: &Field| match &f.param {
        Some(p) => param_value(m, sol, p),
        None => f.value,
    };
    let source = |f: &Field| match (&f.param, &f.source) {
        (Some(p), _) => Some(format!("param:{p}")),
        (None, s) => s.clone(),
    };
    m.openings
        .iter()
        .filter(|o| m.rooms[&m.faces[&o.face].room].floor == floor)
        .map(|o| {
            let placed = graph::place_opening(m, sol, g, o);
            let mut src = Map::new();
            for (name, f) in o.fields() {
                src.insert(name.to_string(), json!(source(f)));
            }
            if let Some(s) = &o.swing {
                src.insert("swing".into(), json!(s.source));
            }
            json!({
                "id": o.id,
                "face": o.face,
                "wall": placed.as_ref().map(|p| &p.wall),
                "from": placed.as_ref().map(|p| &p.from),
                "offset": placed.as_ref().map(|p| p.offset),
                "width": value(&o.width),
                "height": o.height.as_ref().and_then(value),
                "sill": o.sill.as_ref().and_then(value),
                "kind": o.kind,
                "swing": o.swing.as_ref().map(|s| &s.value),
                "source": src,
            })
        })
        .collect()
}

/// The first kind of evidence that holds a face: tape, then the occupancy map, then the plan
/// image; `derived` when only relations to other faces fix it.
fn face_source(evidence: &[&str]) -> &'static str {
    if evidence.contains(&"tape") {
        "tape"
    } else if evidence.contains(&"occupancy_map") {
        "occupancy_map"
    } else if evidence.contains(&"plan_image") {
        "plan_image"
    } else {
        "derived"
    }
}

fn faces_json(m: &Measurements, sol: &Solution) -> Map<String, Value> {
    m.faces
        .iter()
        .map(|(id, f)| {
            let (len, g) = sol.face_length(id).unwrap();
            let taped = taped_length(m, id);
            let ev = evidence(m, sol, id);
            let (dir, angle) = direction(m, id);
            let mut face = json!({
                "room": f.room,
                "from": f.from,
                "to": f.to,
                "kind": f.kind,
                "thickness": thickness(m, sol, f),
                "dir": dir,
                "taped": taped,
                "length": len,
                "sigma": sol.sigma(&g),
                "residual": taped.map(|t| len - t),
                "source": face_source(&ev),
                "evidence": ev,
                "photo": sol.image_length(id),
            });
            if let Some(a) = angle {
                face["angle"] = json!(a);
            }
            (id.clone(), face)
        })
        .collect()
}

fn solve_json(m: &Measurements, sol: &Solution) -> Value {
    json!({
        "parameters": parameters_json(m, sol),
        "references": references_json(m, sol),
        "residuals": residuals_json(m, sol),
        "fit": crate::fit::fit(m, sol),
    })
}

/// Each reference's fitted transform, by id: an occupancy map's rotation, translation and scale
/// onto the plan (`plan = scale R(phi) map + t`). A plan image has no fitted transform.
fn references_json(m: &Measurements, sol: &Solution) -> Map<String, Value> {
    m.references
        .keys()
        .filter_map(|id| {
            let [phi, tx, ty, sc] = sol.map_transform(id)?;
            let t = json!({
                "kind": "occupancy_map",
                "phi_deg": phi.to_degrees(),
                "t": [tx, ty],
                "scale": sc,
            });
            Some((id.clone(), t))
        })
        .collect()
}

/// Solved less taped, per dimension: keyed by face for a length, `from->to` for a distance.
fn residuals_json(m: &Measurements, sol: &Solution) -> Map<String, Value> {
    m.dimensions
        .iter()
        .map(|d| match &d.target {
            DimTarget::Length { face } => {
                let (len, _) = sol.face_length(face).unwrap();
                (face.clone(), json!(len - d.value))
            }
            DimTarget::Between { a, b } => {
                let (p, q) = (sol.corner(a).unwrap(), sol.corner(b).unwrap());
                let r = (q[0] - p[0]).hypot(q[1] - p[1]) - d.value;
                (format!("{a}<->{b}"), json!(r))
            }
            DimTarget::Distance { from, to } => {
                let r = distance(m, sol, from, to) - d.value;
                (format!("{from}->{to}"), json!(r))
            }
        })
        .collect()
}

fn parameters_json(m: &Measurements, sol: &Solution) -> Map<String, Value> {
    m.parameters
        .iter()
        .map(|(name, p)| {
            let k = p.scale();
            let entry = match sol.param(name) {
                Some((v, Some(col))) => json!({
                    "unit": p.unit(),
                    "value": v / k,
                    "sigma": sol.cov[(col, col)].max(0.0).sqrt() / k,
                    "estimated": true,
                }),
                Some((v, None)) => json!({
                    "unit": p.unit(),
                    "value": v / k,
                    "sigma": if p.fixed { Some(0.0) } else { p.sigma },
                    "estimated": false,
                }),
                None => {
                    json!({"unit": p.unit(), "value": null, "sigma": null, "estimated": false})
                }
            };
            (name.clone(), entry)
        })
        .collect()
}
