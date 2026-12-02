//! `plan.json` in the schema `render.py` reads.

use serde_json::{json, Map, Value};

use crate::model::*;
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

/// Point where the line through `p` along `d` meets the line through `q` along `e`.
fn isect(p: P, d: P, q: P, e: P) -> P {
    let den = d[0] * e[1] - d[1] * e[0];
    let s = ((q[0] - p[0]) * e[1] - (q[1] - p[1]) * e[0]) / den;
    [p[0] + d[0] * s, p[1] + d[1] * s]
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

fn orientation(poly: &[P]) -> f64 {
    if signed_area(poly) > 0.0 {
        1.0
    } else {
        -1.0
    }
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

/// Direction class of a face: H (level), V (square), A (on the slant), B (square to the slant),
/// F (free).
pub fn direction(m: &Measurements, face: &str) -> &'static str {
    for c in m.constraints.iter().filter(|c| c.basis != Basis::Candidate) {
        match &c.relation {
            Relation::Horizontal { face: Some(f), .. } if f == face => return "H",
            Relation::Vertical { face: Some(f), .. } if f == face => return "V",
            Relation::Angle { face: f, param } if f == face => {
                let (_, off) = parse_angle_param(param).unwrap_or(("", 0.0));
                return if (off.rem_euclid(180.0) - 90.0).abs() < 1e-9 {
                    "B"
                } else {
                    "A"
                };
            }
            _ => {}
        }
    }
    "F"
}

/// Outer boundary of a room's walls: each face pushed outwards by its wall thickness, mitred.
/// Where two neighbouring faces run straight on (within 0.06 degrees) at different thicknesses,
/// the boundary steps from one offset line to the other.
pub fn offset_polygon(m: &Measurements, sol: &Solution, room: &Room) -> Vec<P> {
    let pts: Vec<P> = room
        .corners
        .iter()
        .map(|c| sol.corner(c).unwrap())
        .collect();
    let sgn = orientation(&pts);
    let k = pts.len();
    let mut lines = Vec::with_capacity(k);
    for i in 0..k {
        let (ca, cb) = (&room.corners[i], &room.corners[(i + 1) % k]);
        let th = m
            .faces
            .values()
            .find(|f| (f.from == *ca && f.to == *cb) || (f.from == *cb && f.to == *ca))
            .map_or(0.0, |f| thickness(m, sol, f));
        let (a, b) = (pts[i], pts[(i + 1) % k]);
        let n = line_normal(a, b);
        let n = [n[0] * sgn, n[1] * sgn];
        lines.push((
            [a[0] - n[0] * th, a[1] - n[1] * th],
            [b[0] - n[0] * th, b[1] - n[1] * th],
        ));
    }
    let mut out = Vec::with_capacity(k);
    for i in 0..k {
        let (a1, a2) = lines[(i + k - 1) % k];
        let (b1, b2) = lines[i];
        let (d1, d2) = (sub(a2, a1), sub(b2, b1));
        let den = d1[0] * d2[1] - d1[1] * d2[0];
        if den.abs() < 1e-9 {
            out.push(b1);
            continue;
        }
        let along = d1[0] * d2[0] + d1[1] * d2[1];
        if along > 0.0 && den.abs() < 1e-3 * d1[0].hypot(d1[1]) * d2[0].hypot(d2[1]) {
            out.push(a2);
            out.push(b1);
            continue;
        }
        let s = ((b1[0] - a1[0]) * d2[1] - (b1[1] - a1[1]) * d2[0]) / den;
        out.push([a1[0] + d1[0] * s, a1[1] + d1[1] * s]);
    }
    out
}

/// The balcony slab of this flat, from the outer wall faces: front edge on the living room's
/// front line, a kink in line with the office/second-bedroom partition, then on the slant to the
/// second bedroom's west wall line. Needs corners L_nw, O_nw, S_ne, S_nw, S_w and parameters
/// t_ext, t_int, alpha.
pub fn balcony(m: &Measurements, sol: &Solution) -> Option<Vec<P>> {
    let c = |id: &str| sol.corner(id);
    let (lnw, onw, sne, snw, sw) = (c("L_nw")?, c("O_nw")?, c("S_ne")?, c("S_nw")?, c("S_w")?);
    let t_ext = param_value(m, sol, "t_ext")?;
    let t_int = param_value(m, sol, "t_int")?;
    let al = sol.param("alpha")?.0;
    let ua = [al.cos(), al.sin()];
    let ub = [-al.sin(), al.cos()];
    let y_front = lnw[1] - t_ext;
    let x_ret = lnw[0] - t_ext;
    let y_off = onw[1] - t_ext;
    let p1 = [x_ret, y_front];
    let p2 = [onw[0] - t_int / 2.0, y_front];
    let ns = line_normal(sne, snw);
    let sn_out = if ns[1] > 0.0 {
        [sne[0] - ns[0] * t_ext, sne[1] - ns[1] * t_ext]
    } else {
        [sne[0] + ns[0] * t_ext, sne[1] + ns[1] * t_ext]
    };
    let nw = line_normal(snw, sw);
    let k = if nw[0] < 0.0 { t_ext } else { -t_ext };
    let sw_line_pt = isect(sw, ub, [snw[0] + nw[0] * k, snw[1] + nw[1] * k], ua);
    let p3 = isect(p2, ua, sw_line_pt, ub);
    let p4 = isect(sn_out, ua, sw_line_pt, ub);
    let p5 = isect(sn_out, ua, [0.0, y_off], [1.0, 0.0]);
    let p6 = [x_ret, y_off];
    Some(vec![p1, p2, p3, p4, p5, p6])
}

pub fn outdoor_polygon(m: &Measurements, sol: &Solution, o: &Outdoor) -> Option<Vec<P>> {
    match o.derived.as_deref() {
        Some("balcony") => balcony(m, sol),
        _ => None,
    }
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

fn taped_length(m: &Measurements, face: &str) -> Option<f64> {
    m.dimensions.iter().find_map(|d| match &d.target {
        DimTarget::Length { face: f } if f == face => Some(d.value),
        _ => None,
    })
}

/// Builds `plan.json`.
pub fn plan_json(m: &Measurements, sol: &Solution) -> Value {
    let alpha = sol.param("alpha").map(|(v, _)| v.to_degrees());
    let map = m
        .references
        .iter()
        .find(|(_, r)| matches!(r, Reference::OccupancyMap(_)))
        .and_then(|(id, _)| sol.map_transform(id));
    let [phi, tx, ty, sc] = map.unwrap_or([0.0, 0.0, 0.0, 1.0]);
    let vertices: Map<String, Value> = sol
        .corner_ids()
        .map(|c| (c.clone(), json!(sol.corner(c).unwrap())))
        .collect();
    let walls_outer: Map<String, Value> = m
        .rooms
        .values()
        .map(|r| (r.name.clone(), json!(offset_polygon(m, sol, r))))
        .collect();
    let balcony = m
        .outdoor
        .iter()
        .find(|o| o.kind == "balcony")
        .and_then(|o| outdoor_polygon(m, sol, o))
        .unwrap_or_default();
    json!({
        "alpha_deg": alpha,
        "lidar_phi_deg": phi.to_degrees(),
        "lidar_t": [tx, ty],
        "lidar_scale": sc,
        "vertices": vertices,
        "edges": edges_json(m, sol),
        "rooms": rooms_json(m, sol),
        "walls_outer": walls_outer,
        "balcony": balcony,
        "tape_residuals": tape_residuals_json(m, sol),
        "parameters": parameters_json(m, sol),
        "fit": crate::fit::fit(m, sol),
    })
}

fn edges_json(m: &Measurements, sol: &Solution) -> Map<String, Value> {
    m.faces
        .iter()
        .map(|(id, f)| {
            let (len, g) = sol.face_length(id).unwrap();
            let edge = json!({
                "from": f.from,
                "to": f.to,
                "dir": direction(m, id),
                "taped": taped_length(m, id),
                "length": len,
                "sigma": sol.sigma(&g),
                "photo": sol.image_length(id),
                "thickness": thickness(m, sol, f),
                "kind": f.kind,
            });
            (id.clone(), edge)
        })
        .collect()
}

/// Each room's polygon and area, with the area the first plan image gives it.
fn rooms_json(m: &Measurements, sol: &Solution) -> Map<String, Value> {
    let areas = m.references.values().find_map(|r| match r {
        Reference::PlanImage(p) => Some(&p.areas),
        _ => None,
    });
    m.rooms
        .iter()
        .map(|(id, r)| {
            let poly: Vec<P> = r.corners.iter().map(|c| sol.corner(c).unwrap()).collect();
            let room = json!({
                "poly": poly,
                "area": polygon_area(&poly),
                "plan2020": areas.and_then(|a| a.get(id)),
            });
            (r.name.clone(), room)
        })
        .collect()
}

/// Solved less taped, per dimension: keyed by face for a length, `from->to` for a distance.
fn tape_residuals_json(m: &Measurements, sol: &Solution) -> Map<String, Value> {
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
                    "value": v / k,
                    "sigma": sol.cov[(col, col)].max(0.0).sqrt() / k,
                    "estimated": true,
                }),
                Some((v, None)) => json!({
                    "value": v / k,
                    "sigma": if p.fixed { Some(0.0) } else { p.sigma },
                    "estimated": false,
                }),
                None => json!({"value": null, "sigma": null, "estimated": false}),
            };
            (name.clone(), entry)
        })
        .collect()
}
