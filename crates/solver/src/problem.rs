//! Compiles `Measurements` into unknowns and weighted residuals with analytic gradients.
//!
//! Unknowns: x, y of every room corner (metres, plan frame: x east, y south), each estimated
//! parameter (metres or radians), and per occupancy map a similarity transform
//! `[rotation, tx, ty, scale]` from map to plan.

use indexmap::IndexMap;

use crate::model::*;
use crate::Error;

#[derive(Clone, Copy, Debug)]
pub(crate) enum PVal {
    Var(usize),
    Const(f64),
}

impl PVal {
    pub fn get(self, x: &[f64]) -> f64 {
        match self {
            PVal::Var(i) => x[i],
            PVal::Const(v) => v,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct FaceIx {
    pub a: usize,
    pub b: usize,
    pub room: usize,
    /// `a -> b` follows the room's corner order.
    pub fwd: bool,
}

#[derive(Clone, Copy, Debug)]
pub(crate) enum Sign {
    /// Signed along the face's outward normal, from the room polygon's orientation.
    Out { room: usize, fwd: bool },
    /// Unsigned distance.
    Abs,
}

#[derive(Clone, Copy, Debug)]
pub(crate) enum Kind {
    /// `x[col] - value`
    Fix { col: usize, value: f64 },
    /// `p_b[axis] - p_a[axis]`
    Level { a: usize, b: usize, axis: usize },
    /// `d x sin(t) - d y cos(t)` with `d = p_b - p_a`, `t = theta + offset`
    Angle {
        a: usize,
        b: usize,
        theta: PVal,
        offset: f64,
    },
    /// `|p_b - p_a| - value`
    Length { a: usize, b: usize, value: f64 },
    /// Distance of corner `q` from the line through `la`, `lb` (measured from `o`), less `off`.
    Offset {
        la: usize,
        lb: usize,
        sign: Sign,
        o: usize,
        q: usize,
        off: PVal,
    },
    /// Distance of corner `q` from a map segment carried into the plan by the map transform at `col`.
    Segment {
        col: usize,
        nm: [f64; 2],
        c1: f64,
        q: usize,
    },
}

/// Where a residual comes from, for reports.
#[derive(Clone, Debug)]
pub enum ResidualOrigin {
    Origin,
    Constraint(usize),
    Dimension(usize),
    PlanLength { reference: String, face: String },
    Segment { reference: String, index: usize },
    Prior(String),
    Sketch(String),
}

#[derive(Clone, Debug)]
pub(crate) struct Residual {
    pub kind: Kind,
    pub sigma: f64,
    pub origin: ResidualOrigin,
}

/// Which evidence goes into a solve.
#[derive(Clone, Debug)]
pub struct SolveOptions {
    /// Scaled face lengths from `plan_image` references.
    pub plan_image_lengths: bool,
    /// Hold every corner near its sketch position at this sigma, so that unmeasured directions
    /// stay finite instead of singular.
    pub sketch_sigma: Option<f64>,
}

impl Default for SolveOptions {
    fn default() -> Self {
        SolveOptions {
            plan_image_lengths: true,
            sketch_sigma: None,
        }
    }
}

/// Row-compressed Jacobian. A row may list a column more than once; entries add.
#[derive(Default, Clone, Debug)]
pub(crate) struct Jac {
    pub indptr: Vec<usize>,
    pub cols: Vec<usize>,
    pub vals: Vec<f64>,
}

impl Jac {
    pub fn row(&self, i: usize) -> impl Iterator<Item = (usize, f64)> + '_ {
        (self.indptr[i]..self.indptr[i + 1]).map(move |k| (self.cols[k], self.vals[k]))
    }

    pub fn rows(&self) -> usize {
        self.indptr.len() - 1
    }
}

pub(crate) struct Problem {
    pub corners: IndexMap<String, usize>,
    pub rooms: Vec<Vec<usize>>,
    pub faces: IndexMap<String, FaceIx>,
    /// Every parameter with a value: estimated (`Var`) or held (`Const`, solver units).
    pub params: IndexMap<String, PVal>,
    /// Base column of each occupancy map's transform.
    pub maps: IndexMap<String, usize>,
    pub n: usize,
    pub x0: Vec<f64>,
    pub residuals: Vec<Residual>,
    /// Scaled face lengths from the first plan image, for every face with both corners picked.
    pub image_lengths: IndexMap<String, f64>,
}

fn line_normal(a: [f64; 2], b: [f64; 2]) -> [f64; 2] {
    let d = [b[0] - a[0], b[1] - a[1]];
    let l = d[0].hypot(d[1]);
    [-d[1] / l, d[0] / l]
}

/// Pixel picks scaled to plan metres.
pub(crate) fn image_metres(p: &PlanImage) -> IndexMap<String, [f64; 2]> {
    let mut sx = 1.0;
    let mut sy = 1.0;
    for a in &p.scale {
        let (pa, pb) = (p.corners[&a.from], p.corners[&a.to]);
        match a.axis {
            Axis::X => sx = (pb[0] - pa[0]).abs() / a.m,
            Axis::Y => sy = (pb[1] - pa[1]).abs() / a.m,
        }
    }
    let o = p.corners[&p.origin.corner];
    p.corners
        .iter()
        .map(|(k, v)| (k.clone(), [(v[0] - o[0]) / sx, (v[1] - o[1]) / sy]))
        .collect()
}

impl Problem {
    pub fn build(m: &Measurements, opt: &SolveOptions) -> Result<Problem, Error> {
        let mut corners = IndexMap::new();
        for c in m.sketch.keys() {
            if m.rooms.values().any(|r| r.corners.contains(c)) {
                let i = corners.len();
                corners.insert(c.clone(), i);
            }
        }
        for c in m
            .constraints
            .iter()
            .filter(|c| c.basis != Basis::Candidate)
            .flat_map(|c| c.relation.subjects())
        {
            if !m.faces.contains_key(&c) && !corners.contains_key(&c) {
                return Err(Error::Model(format!(
                    "corner {c} is in a constraint but in no room"
                )));
            }
        }
        let room_ids: IndexMap<String, usize> = m
            .rooms
            .keys()
            .enumerate()
            .map(|(i, k)| (k.clone(), i))
            .collect();
        let rooms: Vec<Vec<usize>> = m
            .rooms
            .values()
            .map(|r| r.corners.iter().map(|c| corners[c]).collect())
            .collect();
        let mut faces = IndexMap::new();
        for (id, f) in &m.faces {
            let room = &m.rooms[&f.room];
            let n = room.corners.len();
            let ia = room.corners.iter().position(|c| *c == f.from).unwrap();
            let fwd = room.corners[(ia + 1) % n] == f.to;
            faces.insert(
                id.clone(),
                FaceIx {
                    a: corners[&f.from],
                    b: corners[&f.to],
                    room: room_ids[&f.room],
                    fwd,
                },
            );
        }

        let applied: Vec<(usize, &Constraint)> = m
            .constraints
            .iter()
            .enumerate()
            .filter(|(_, c)| c.basis != Basis::Candidate)
            .collect();
        let mut used: Vec<&str> = Vec::new();
        for (_, c) in &applied {
            match &c.relation {
                Relation::Angle { param, .. } => used.push(parse_angle_param(param).unwrap().0),
                Relation::ParallelOffset { thickness, .. } => used.push(thickness),
                Relation::PointOnFace {
                    offset: Some(o), ..
                } => used.push(o),
                _ => {}
            }
        }

        let mut n = 2 * corners.len();
        let mut x0: Vec<f64> = corners.keys().flat_map(|c| m.sketch[c]).collect();
        let mut params = IndexMap::new();
        for (name, p) in &m.parameters {
            let k = p.scale();
            let held = p.prior.map(|v| PVal::Const(v * k));
            let pv = if p.fixed || !used.contains(&name.as_str()) {
                held
            } else {
                let init = p.initial.or(p.prior).ok_or_else(|| {
                    Error::Model(format!(
                        "parameter {name} is used but has no prior or initial value"
                    ))
                })?;
                x0.push(init * k);
                n += 1;
                Some(PVal::Var(n - 1))
            };
            match pv {
                Some(v) => {
                    params.insert(name.clone(), v);
                }
                None if used.contains(&name.as_str()) => {
                    return Err(Error::Model(format!(
                        "parameter {name} is fixed but has no prior"
                    )));
                }
                None => {}
            }
        }

        let mut maps = IndexMap::new();
        for (id, r) in &m.references {
            if let Reference::OccupancyMap(om) = r {
                let phi = om.initial.rotation_deg.to_radians();
                let s = om.initial.scale;
                let (c, sn) = (phi.cos(), phi.sin());
                let o = om.initial.origin_at;
                x0.extend([
                    phi,
                    -s * (c * o[0] - sn * o[1]),
                    -s * (sn * o[0] + c * o[1]),
                    s,
                ]);
                maps.insert(id.clone(), n);
                n += 4;
            }
        }

        let mut image_lengths = IndexMap::new();
        let mut residuals = Vec::new();
        let sig = &m.settings.sigma;
        let o = corners[&m.settings.origin.corner];
        for axis in 0..2 {
            residuals.push(Residual {
                kind: Kind::Fix {
                    col: 2 * o + axis,
                    value: 0.0,
                },
                sigma: m.settings.origin.sigma,
                origin: ResidualOrigin::Origin,
            });
        }

        let face_line = |f: &str, q: usize, sign: bool, off: PVal| {
            let fx = faces[f];
            let s = if sign {
                Sign::Out {
                    room: fx.room,
                    fwd: fx.fwd,
                }
            } else {
                Sign::Abs
            };
            Kind::Offset {
                la: fx.a,
                lb: fx.b,
                sign: s,
                o: fx.a,
                q,
                off,
            }
        };
        let pval = |name: &str| params[name];
        for (ci, c) in &applied {
            let sigma = |default: f64| {
                if c.basis == Basis::Assumed {
                    c.sigma.unwrap()
                } else {
                    default
                }
            };
            let mut push = |kind: Kind, s: f64| {
                residuals.push(Residual {
                    kind,
                    sigma: s,
                    origin: ResidualOrigin::Constraint(*ci),
                })
            };
            match &c.relation {
                Relation::Horizontal { face, points } | Relation::Vertical { face, points } => {
                    let axis = if matches!(c.relation, Relation::Horizontal { .. }) {
                        1
                    } else {
                        0
                    };
                    let (a, b) = match (face, points) {
                        (Some(f), _) => (faces[f].a, faces[f].b),
                        (None, Some([p, q])) => (corners[p], corners[q]),
                        _ => unreachable!(),
                    };
                    push(Kind::Level { a, b, axis }, sigma(sig.direction));
                }
                Relation::Angle { face, param } => {
                    let (name, off) = parse_angle_param(param).unwrap();
                    let fx = faces[face];
                    let k = m.parameters[name].scale();
                    push(
                        Kind::Angle {
                            a: fx.a,
                            b: fx.b,
                            theta: pval(name),
                            offset: off * k,
                        },
                        sigma(sig.direction),
                    );
                }
                Relation::ParallelOffset {
                    faces: [fa, fb],
                    thickness,
                } => {
                    for q in [faces[fb].a, faces[fb].b] {
                        push(face_line(fa, q, true, pval(thickness)), sigma(sig.offset));
                    }
                }
                Relation::Collinear { faces: [fa, fb] } => {
                    for q in [faces[fb].a, faces[fb].b] {
                        push(face_line(fa, q, true, PVal::Const(0.0)), sigma(sig.offset));
                    }
                }
                Relation::PointOnFace {
                    point,
                    face,
                    offset,
                } => {
                    let off = offset.as_deref().map_or(PVal::Const(0.0), pval);
                    push(
                        face_line(face, corners[point], true, off),
                        sigma(sig.offset),
                    );
                }
            }
        }

        let mut taped: Vec<&str> = Vec::new();
        for (di, d) in m.dimensions.iter().enumerate() {
            let s = d.sigma.unwrap_or(sig.tape);
            let origin = ResidualOrigin::Dimension(di);
            match &d.target {
                DimTarget::Length { face } => {
                    taped.push(face);
                    let fx = faces[face];
                    residuals.push(Residual {
                        kind: Kind::Length {
                            a: fx.a,
                            b: fx.b,
                            value: d.value,
                        },
                        sigma: s,
                        origin,
                    });
                }
                DimTarget::Distance { from, to } => {
                    let qs = match faces.get(to) {
                        Some(t) => vec![t.a, t.b],
                        None => vec![corners[to]],
                    };
                    for q in qs {
                        residuals.push(Residual {
                            kind: face_line(from, q, false, PVal::Const(d.value)),
                            sigma: s,
                            origin: origin.clone(),
                        });
                    }
                }
            }
        }

        let mut first_image = true;
        for (rid, r) in &m.references {
            match r {
                Reference::PlanImage(p) => {
                    let pm = image_metres(p);
                    for (fid, f) in &m.faces {
                        let (Some(a), Some(b)) = (pm.get(&f.from), pm.get(&f.to)) else {
                            continue;
                        };
                        let len = (b[0] - a[0]).hypot(b[1] - a[1]);
                        if first_image {
                            image_lengths.insert(fid.clone(), len);
                        }
                        if opt.plan_image_lengths && !taped.contains(&fid.as_str()) {
                            let fx = faces[fid];
                            residuals.push(Residual {
                                kind: Kind::Length {
                                    a: fx.a,
                                    b: fx.b,
                                    value: len,
                                },
                                sigma: p.sigma,
                                origin: ResidualOrigin::PlanLength {
                                    reference: rid.clone(),
                                    face: fid.clone(),
                                },
                            });
                        }
                    }
                    first_image = false;
                }
                Reference::OccupancyMap(om) => {
                    let col = maps[rid];
                    for (si, seg) in om.segments.iter().enumerate() {
                        let nm = line_normal(seg.a, seg.b);
                        let c1 = nm[0] * seg.a[0] + nm[1] * seg.a[1];
                        let fx = faces[&seg.face];
                        for q in [fx.a, fx.b] {
                            residuals.push(Residual {
                                kind: Kind::Segment { col, nm, c1, q },
                                sigma: om.sigma,
                                origin: ResidualOrigin::Segment {
                                    reference: rid.clone(),
                                    index: si,
                                },
                            });
                        }
                    }
                }
            }
        }

        for (name, pv) in &params {
            let p = &m.parameters[name];
            if let (PVal::Var(col), Some(prior), Some(s)) = (*pv, p.prior, p.sigma) {
                residuals.push(Residual {
                    kind: Kind::Fix {
                        col,
                        value: prior * p.scale(),
                    },
                    sigma: s * p.scale(),
                    origin: ResidualOrigin::Prior(name.clone()),
                });
            }
        }

        if let Some(s) = opt.sketch_sigma {
            for (c, &i) in &corners {
                for axis in 0..2 {
                    residuals.push(Residual {
                        kind: Kind::Fix {
                            col: 2 * i + axis,
                            value: m.sketch[c][axis],
                        },
                        sigma: s,
                        origin: ResidualOrigin::Sketch(c.clone()),
                    });
                }
            }
        }

        Ok(Problem {
            corners,
            rooms,
            faces,
            params,
            maps,
            n,
            x0,
            residuals,
            image_lengths,
        })
    }

    pub fn corner(x: &[f64], c: usize) -> [f64; 2] {
        [x[2 * c], x[2 * c + 1]]
    }

    /// +1 if the room polygon turns counter-clockwise in (x, y), else -1.
    pub fn orientation(&self, x: &[f64], room: usize) -> f64 {
        let r = &self.rooms[room];
        let mut s = 0.0;
        for i in 0..r.len() {
            let p = Self::corner(x, r[i]);
            let q = Self::corner(x, r[(i + 1) % r.len()]);
            s += p[0] * q[1] - p[1] * q[0];
        }
        if s > 0.0 {
            1.0
        } else {
            -1.0
        }
    }

    /// Unit normal of a face pointing out of its room.
    pub fn normal_out(&self, x: &[f64], face: &FaceIx) -> [f64; 2] {
        let n = line_normal(Self::corner(x, face.a), Self::corner(x, face.b));
        let s = -self.orientation(x, face.room) * if face.fwd { 1.0 } else { -1.0 };
        [s * n[0], s * n[1]]
    }

    /// Whitened residuals, and their Jacobian when `jac` is given.
    pub fn eval(&self, x: &[f64], r: &mut Vec<f64>, mut jac: Option<&mut Jac>) {
        r.clear();
        if let Some(j) = jac.as_deref_mut() {
            j.indptr.clear();
            j.cols.clear();
            j.vals.clear();
            j.indptr.push(0);
        }
        let orient: Vec<f64> = (0..self.rooms.len())
            .map(|i| self.orientation(x, i))
            .collect();
        let mut g: Vec<(usize, f64)> = Vec::with_capacity(16);
        for res in &self.residuals {
            g.clear();
            let f = eval_kind(&res.kind, x, &orient, &mut g);
            r.push(f / res.sigma);
            if let Some(j) = jac.as_deref_mut() {
                for &(c, v) in &g {
                    j.cols.push(c);
                    j.vals.push(v / res.sigma);
                }
                j.indptr.push(j.cols.len());
            }
        }
    }
}

fn push2(g: &mut Vec<(usize, f64)>, c: usize, v: [f64; 2]) {
    g.push((2 * c, v[0]));
    g.push((2 * c + 1, v[1]));
}

/// Value of one residual before whitening, with its gradient appended to `g`.
fn eval_kind(k: &Kind, x: &[f64], orient: &[f64], g: &mut Vec<(usize, f64)>) -> f64 {
    let p = |c: usize| [x[2 * c], x[2 * c + 1]];
    match *k {
        Kind::Fix { col, value } => {
            g.push((col, 1.0));
            x[col] - value
        }
        Kind::Level { a, b, axis } => {
            g.push((2 * b + axis, 1.0));
            g.push((2 * a + axis, -1.0));
            p(b)[axis] - p(a)[axis]
        }
        Kind::Angle {
            a,
            b,
            theta,
            offset,
        } => {
            let t = theta.get(x) + offset;
            let (s, c) = t.sin_cos();
            let (pa, pb) = (p(a), p(b));
            let d = [pb[0] - pa[0], pb[1] - pa[1]];
            push2(g, b, [s, -c]);
            push2(g, a, [-s, c]);
            if let PVal::Var(col) = theta {
                g.push((col, d[0] * c + d[1] * s));
            }
            d[0] * s - d[1] * c
        }
        Kind::Length { a, b, value } => {
            let (pa, pb) = (p(a), p(b));
            let d = [pb[0] - pa[0], pb[1] - pa[1]];
            let l = d[0].hypot(d[1]);
            push2(g, b, [d[0] / l, d[1] / l]);
            push2(g, a, [-d[0] / l, -d[1] / l]);
            l - value
        }
        Kind::Offset {
            la,
            lb,
            sign,
            o,
            q,
            off,
        } => {
            let (pa, pb, po, pq) = (p(la), p(lb), p(o), p(q));
            let d = [pb[0] - pa[0], pb[1] - pa[1]];
            let l = d[0].hypot(d[1]);
            let u = [d[0] / l, d[1] / l];
            let nn = [-u[1], u[0]];
            let w = [pq[0] - po[0], pq[1] - po[1]];
            let dist = nn[0] * w[0] + nn[1] * w[1];
            let v = [w[1], -w[0]];
            let uv = u[0] * v[0] + u[1] * v[1];
            let dd = [(v[0] - u[0] * uv) / l, (v[1] - u[1] * uv) / l];
            let s = match sign {
                Sign::Out { room, fwd } => -orient[room] * if fwd { 1.0 } else { -1.0 },
                Sign::Abs => {
                    if dist < 0.0 {
                        -1.0
                    } else {
                        1.0
                    }
                }
            };
            push2(g, lb, [s * dd[0], s * dd[1]]);
            push2(g, la, [-s * dd[0], -s * dd[1]]);
            push2(g, q, [s * nn[0], s * nn[1]]);
            push2(g, o, [-s * nn[0], -s * nn[1]]);
            if let PVal::Var(col) = off {
                g.push((col, -1.0));
            }
            s * dist - off.get(x)
        }
        Kind::Segment { col, nm, c1, q } => {
            let (phi, t, sc) = (x[col], [x[col + 1], x[col + 2]], x[col + 3]);
            let (s, c) = phi.sin_cos();
            let n = [c * nm[0] - s * nm[1], s * nm[0] + c * nm[1]];
            let pq = p(q);
            let w = [pq[0] - t[0], pq[1] - t[1]];
            push2(g, q, n);
            g.push((col + 1, -n[0]));
            g.push((col + 2, -n[1]));
            g.push((col + 3, -c1));
            g.push((col, -n[1] * w[0] + n[0] * w[1]));
            n[0] * w[0] + n[1] * w[1] - sc * c1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Analytic gradients against central differences, for every residual kind.
    #[test]
    fn gradients_match_finite_differences() {
        let x: Vec<f64> = vec![
            0.1, 0.2, 2.3, 0.4, 2.1, 1.9, -0.2, 2.2, 0.31, 0.12, 0.25, -0.4, 1.01,
        ];
        let rooms = vec![vec![0, 1, 2, 3]];
        let kinds = [
            Kind::Fix { col: 8, value: 0.3 },
            Kind::Level {
                a: 0,
                b: 1,
                axis: 1,
            },
            Kind::Angle {
                a: 1,
                b: 2,
                theta: PVal::Var(8),
                offset: 0.5,
            },
            Kind::Length {
                a: 2,
                b: 3,
                value: 2.0,
            },
            Kind::Offset {
                la: 0,
                lb: 1,
                sign: Sign::Out { room: 0, fwd: true },
                o: 0,
                q: 2,
                off: PVal::Var(9),
            },
            Kind::Offset {
                la: 1,
                lb: 2,
                sign: Sign::Abs,
                o: 2,
                q: 3,
                off: PVal::Const(0.4),
            },
            Kind::Segment {
                col: 9,
                nm: [0.6, 0.8],
                c1: 0.7,
                q: 3,
            },
        ];
        let prob = Problem {
            corners: IndexMap::new(),
            rooms,
            faces: IndexMap::new(),
            params: IndexMap::new(),
            maps: IndexMap::new(),
            n: x.len(),
            x0: x.clone(),
            residuals: vec![],
            image_lengths: IndexMap::new(),
        };
        for k in &kinds {
            let orient: Vec<f64> = (0..1).map(|i| prob.orientation(&x, i)).collect();
            let mut g = Vec::new();
            eval_kind(k, &x, &orient, &mut g);
            let mut dense = vec![0.0; x.len()];
            for (c, v) in g {
                dense[c] += v;
            }
            for i in 0..x.len() {
                let h = 1e-6;
                let mut xp = x.clone();
                xp[i] += h;
                let mut xm = x.clone();
                xm[i] -= h;
                let mut tmp = Vec::new();
                let fp = eval_kind(k, &xp, &orient, &mut tmp);
                let fm = eval_kind(k, &xm, &orient, &mut tmp);
                let fd = (fp - fm) / (2.0 * h);
                assert!(
                    (fd - dense[i]).abs() < 1e-7,
                    "{k:?} column {i}: analytic {} numeric {fd}",
                    dense[i]
                );
            }
        }
    }
}
