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
    /// `a -> b` follows the room's corner order.
    pub fwd: bool,
}

#[derive(Clone, Copy, Debug)]
pub(crate) enum Sign {
    /// Signed along the face's outward normal. Room corners run clockwise on the plan, so the
    /// outward normal lies to the left of a face walked in room order.
    Out { fwd: bool },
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
    /// Distance of the midpoint of corners `q` from the line through `la`, `lb` (measured from
    /// `o`), less `k` times `off`. A single corner is given twice.
    Offset {
        la: usize,
        lb: usize,
        sign: Sign,
        o: usize,
        q: [usize; 2],
        off: PVal,
        k: f64,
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
    /// A floor's origin corner.
    Origin(String),
    Constraint(usize),
    Dimension(usize),
    PlanLength {
        reference: String,
        face: String,
    },
    Segment {
        reference: String,
        index: usize,
    },
    Prior(String),
    Sketch(String),
    /// A corner held at a point while the editor drags it.
    Pin(String),
}

#[derive(Clone, Debug)]
pub(crate) struct Residual {
    pub kind: Kind,
    pub sigma: f64,
    pub origin: ResidualOrigin,
}

/// Sigma of the prior that holds a corner at its sketch position, metres. Its information
/// (1 per m^2) is negligible against a 5 cm reading's (400 per m^2).
pub const SKETCH_SIGMA: f64 = 1.0;

/// Which evidence goes into a solve.
#[derive(Clone, Debug)]
pub struct SolveOptions {
    /// Scaled face lengths from `plan_image` references.
    pub plan_image_lengths: bool,
    /// Hold every corner near its sketch position at this sigma, so that unmeasured directions
    /// stay finite instead of singular.
    pub sketch_sigma: Option<f64>,
    /// Hold at its sketch position, at this sigma, each corner the evidence leaves undetermined.
    /// Without it, such a corner can run off: one held only by direction constraints slides along
    /// its face, because lengthening a face shrinks any tilt residual on it.
    pub loose_sigma: Option<f64>,
    /// Corners held at a point, each at its own sigma.
    pub pins: Vec<Pin>,
}

/// A corner held at `at`, metres, with sigma `sigma`.
#[derive(Clone, Debug, serde::Deserialize)]
pub struct Pin {
    pub corner: String,
    pub at: [f64; 2],
    pub sigma: f64,
}

impl Default for SolveOptions {
    fn default() -> Self {
        SolveOptions {
            plan_image_lengths: true,
            sketch_sigma: None,
            loose_sigma: Some(SKETCH_SIGMA),
            pins: Vec::new(),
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
        let k = a.pixels_per_metre(&p.corners).unwrap_or(1.0);
        match a.axis {
            Axis::X => sx = k,
            Axis::Y => sy = k,
            Axis::Both => (sx, sy) = (k, k),
        }
    }
    let o = p.corners[&p.origin.corner];
    p.corners
        .iter()
        .map(|(k, v)| (k.clone(), [(v[0] - o[0]) / sx, (v[1] - o[1]) / sy]))
        .collect()
}

/// Constraints the solve applies, with their index in `m.constraints`.
fn applied(m: &Measurements) -> impl Iterator<Item = (usize, &Constraint)> {
    m.constraints
        .iter()
        .enumerate()
        .filter(|(_, c)| c.basis != Basis::Candidate)
}

/// Every sketched corner that belongs to a room, in sketch order.
fn index_corners(m: &Measurements) -> Result<IndexMap<String, usize>, Error> {
    let mut corners = IndexMap::new();
    for c in m.sketch.keys() {
        if m.rooms.values().any(|r| r.corners.contains(c)) {
            let i = corners.len();
            corners.insert(c.clone(), i);
        }
    }
    for c in applied(m).flat_map(|(_, c)| c.relation.subjects()) {
        if !m.faces.contains_key(&c) && !corners.contains_key(&c) {
            return Err(Error::Model(format!(
                "corner {c} is in a constraint but in no room"
            )));
        }
    }
    Ok(corners)
}

/// Each face's corner columns, and whether it runs the same way as its room's corner list.
fn index_faces(m: &Measurements, corners: &IndexMap<String, usize>) -> IndexMap<String, FaceIx> {
    m.faces
        .iter()
        .map(|(id, f)| {
            let room = &m.rooms[&f.room];
            let n = room.corners.len();
            let ia = room.corners.iter().position(|c| *c == f.from).unwrap();
            let fx = FaceIx {
                a: corners[&f.from],
                b: corners[&f.to],
                fwd: room.corners[(ia + 1) % n] == f.to,
            };
            (id.clone(), fx)
        })
        .collect()
}

/// A parameter is estimated when an applied constraint uses it and it is not fixed; otherwise it
/// is held at its prior. Appends each estimated parameter's starting value to `x0`.
fn index_parameters(m: &Measurements, x0: &mut Vec<f64>) -> Result<IndexMap<String, PVal>, Error> {
    let used: Vec<&str> = applied(m)
        .filter_map(|(_, c)| match &c.relation {
            Relation::Angle { param, .. } => Some(parse_angle_param(param).unwrap().0),
            Relation::ParallelOffset { thickness, .. } => Some(thickness.as_str()),
            Relation::PointOnFace {
                offset: Some(o), ..
            } => Some(o.as_str()),
            _ => None,
        })
        .collect();
    let mut params = IndexMap::new();
    for (name, p) in &m.parameters {
        let k = p.scale();
        let is_used = used.contains(&name.as_str());
        let pv = if p.fixed || !is_used {
            p.prior.map(|v| PVal::Const(v * k))
        } else {
            let init = p.initial.or(p.prior).ok_or_else(|| {
                Error::Model(format!(
                    "parameter {name} is used but has no prior or initial value"
                ))
            })?;
            x0.push(init * k);
            Some(PVal::Var(x0.len() - 1))
        };
        match pv {
            Some(v) => {
                params.insert(name.clone(), v);
            }
            None if is_used => {
                return Err(Error::Model(format!(
                    "parameter {name} is fixed but has no prior"
                )));
            }
            None => {}
        }
    }
    Ok(params)
}

/// Appends each occupancy map's starting transform `[rotation, tx, ty, scale]` to `x0` and
/// returns its base column.
fn index_maps(m: &Measurements, x0: &mut Vec<f64>) -> IndexMap<String, usize> {
    let mut maps = IndexMap::new();
    for (id, r) in &m.references {
        if let Reference::OccupancyMap(om) = r {
            let phi = om.initial.rotation_deg.to_radians();
            let s = om.initial.scale;
            let (c, sn) = (phi.cos(), phi.sin());
            let o = om.initial.origin_at;
            maps.insert(id.clone(), x0.len());
            x0.extend([
                phi,
                -s * (c * o[0] - sn * o[1]),
                -s * (sn * o[0] + c * o[1]),
                s,
            ]);
        }
    }
    maps
}

impl Problem {
    /// Compiles the measurements into unknowns, their starting values and whitened residuals. The
    /// unknowns are every room corner, then each estimated parameter, then four per occupancy map.
    pub fn build(m: &Measurements, opt: &SolveOptions) -> Result<Problem, Error> {
        let corners = index_corners(m)?;
        let faces = index_faces(m, &corners);
        let mut x0: Vec<f64> = corners.keys().flat_map(|c| m.sketch[c]).collect();
        let params = index_parameters(m, &mut x0)?;
        let maps = index_maps(m, &mut x0);
        let mut p = Problem {
            corners,
            faces,
            params,
            maps,
            n: x0.len(),
            x0,
            residuals: Vec::new(),
            image_lengths: IndexMap::new(),
        };
        p.add_origin(m);
        p.add_constraints(m);
        let taped = p.add_dimensions(m);
        p.add_references(m, opt, &taped);
        p.add_priors(m);
        if let Some(s) = opt.sketch_sigma {
            p.add_sketch(m, s, |_| true);
        } else if let Some(s) = opt.loose_sigma {
            let loose = p.loose_corners(s);
            p.add_sketch(m, s, |i| loose.contains(&i));
        }
        p.add_pins(&opt.pins)?;
        Ok(p)
    }

    fn push(&mut self, kind: Kind, sigma: f64, origin: ResidualOrigin) {
        self.residuals.push(Residual {
            kind,
            sigma,
            origin,
        });
    }

    /// Distance of corners `q` (their midpoint) from a face's line, less `k` times `off`: signed
    /// outward when `outward`, unsigned otherwise.
    fn face_line(&self, f: &str, q: [usize; 2], outward: bool, off: PVal, k: f64) -> Kind {
        let fx = self.faces[f];
        Kind::Offset {
            la: fx.a,
            lb: fx.b,
            sign: if outward {
                Sign::Out { fwd: fx.fwd }
            } else {
                Sign::Abs
            },
            o: fx.a,
            q,
            off,
            k,
        }
    }

    fn add_origin(&mut self, m: &Measurements) {
        for (id, floor) in &m.floors {
            let o = self.corners[&floor.origin.corner];
            for axis in 0..2 {
                let kind = Kind::Fix {
                    col: 2 * o + axis,
                    value: 0.0,
                };
                self.push(kind, floor.origin.sigma, ResidualOrigin::Origin(id.clone()));
            }
        }
    }

    fn add_constraints(&mut self, m: &Measurements) {
        let sig = &m.settings.sigma;
        for (ci, c) in applied(m) {
            let sigma = |default: f64| match c.basis {
                Basis::Assumed => c.sigma.unwrap(),
                _ => default,
            };
            let origin = || ResidualOrigin::Constraint(ci);
            let pval = |name: &str| self.params[name];
            let kinds: Vec<(Kind, f64)> = match &c.relation {
                Relation::Horizontal { face, points } | Relation::Vertical { face, points } => {
                    let axis = match c.relation {
                        Relation::Horizontal { .. } => 1,
                        _ => 0,
                    };
                    let (a, b) = match (face, points) {
                        (Some(f), _) => (self.faces[f].a, self.faces[f].b),
                        (None, Some([p, q])) => (self.corners[p], self.corners[q]),
                        _ => unreachable!(),
                    };
                    vec![(Kind::Level { a, b, axis }, sigma(sig.direction))]
                }
                Relation::Angle { face, param } => {
                    let (name, off) = parse_angle_param(param).unwrap();
                    let fx = self.faces[face];
                    let theta = pval(name);
                    let offset = off * m.parameters[name].scale();
                    let kind = Kind::Angle {
                        a: fx.a,
                        b: fx.b,
                        theta,
                        offset,
                    };
                    vec![(kind, sigma(sig.direction))]
                }
                Relation::ParallelOffset {
                    faces: [fa, fb],
                    thickness,
                } => self.corners_on_line(fa, fb, pval(thickness), sigma(sig.offset)),
                Relation::Collinear { faces: [fa, fb] } => {
                    self.corners_on_line(fa, fb, PVal::Const(0.0), sigma(sig.offset))
                }
                Relation::PointOnFace {
                    point,
                    face,
                    offset,
                    offset_scale,
                } => {
                    let off = offset.as_deref().map_or(PVal::Const(0.0), pval);
                    let q = [self.corners[point]; 2];
                    let k = offset_scale.unwrap_or(1.0);
                    vec![(self.face_line(face, q, true, off, k), sigma(sig.offset))]
                }
            };
            for (kind, s) in kinds {
                self.push(kind, s, origin());
            }
        }
    }

    /// Both corners of face `fb` on face `fa`'s line moved outward by `off`.
    fn corners_on_line(&self, fa: &str, fb: &str, off: PVal, sigma: f64) -> Vec<(Kind, f64)> {
        let fx = self.faces[fb];
        [fx.a, fx.b]
            .into_iter()
            .map(|q| (self.face_line(fa, [q, q], true, off, 1.0), sigma))
            .collect()
    }

    /// Adds the taped dimensions and returns the faces with a taped length.
    fn add_dimensions<'m>(&mut self, m: &'m Measurements) -> Vec<&'m str> {
        let mut taped = Vec::new();
        for (di, d) in m.dimensions.iter().enumerate() {
            let s = d.sigma.unwrap_or(m.settings.sigma.tape);
            let kind = match &d.target {
                DimTarget::Length { face } => {
                    taped.push(face.as_str());
                    let fx = self.faces[face];
                    Kind::Length {
                        a: fx.a,
                        b: fx.b,
                        value: d.value,
                    }
                }
                DimTarget::Between { a, b } => Kind::Length {
                    a: self.corners[a],
                    b: self.corners[b],
                    value: d.value,
                },
                DimTarget::Distance { from, to } => {
                    let q = match self.faces.get(to) {
                        Some(t) => [t.a, t.b],
                        None => [self.corners[to]; 2],
                    };
                    self.face_line(from, q, false, PVal::Const(d.value), 1.0)
                }
            };
            self.push(kind, s, ResidualOrigin::Dimension(di));
        }
        taped
    }

    fn add_references(&mut self, m: &Measurements, opt: &SolveOptions, taped: &[&str]) {
        let mut first_image = true;
        for (rid, r) in &m.references {
            match r {
                Reference::PlanImage(p) => {
                    self.add_plan_image(m, rid, p, first_image, opt.plan_image_lengths, taped);
                    first_image = false;
                }
                Reference::OccupancyMap(om) => self.add_occupancy_map(rid, om),
            }
        }
    }

    /// Records the scaled length of every face with both corners picked; when `apply`, fits each
    /// untaped one.
    fn add_plan_image(
        &mut self,
        m: &Measurements,
        rid: &str,
        p: &PlanImage,
        record: bool,
        apply: bool,
        taped: &[&str],
    ) {
        let pm = image_metres(p);
        for (fid, f) in &m.faces {
            let (Some(a), Some(b)) = (pm.get(&f.from), pm.get(&f.to)) else {
                continue;
            };
            let len = (b[0] - a[0]).hypot(b[1] - a[1]);
            if record {
                self.image_lengths.insert(fid.clone(), len);
            }
            if apply && !taped.contains(&fid.as_str()) {
                let fx = self.faces[fid];
                let kind = Kind::Length {
                    a: fx.a,
                    b: fx.b,
                    value: len,
                };
                let origin = ResidualOrigin::PlanLength {
                    reference: rid.to_string(),
                    face: fid.clone(),
                };
                self.push(kind, p.sigma, origin);
            }
        }
    }

    fn add_occupancy_map(&mut self, rid: &str, om: &OccupancyMap) {
        let col = self.maps[rid];
        for (si, seg) in om.segments.iter().enumerate() {
            let nm = line_normal(seg.a, seg.b);
            let c1 = nm[0] * seg.a[0] + nm[1] * seg.a[1];
            let fx = self.faces[&seg.face];
            for q in [fx.a, fx.b] {
                let origin = ResidualOrigin::Segment {
                    reference: rid.to_string(),
                    index: si,
                };
                self.push(Kind::Segment { col, nm, c1, q }, om.sigma, origin);
            }
        }
    }

    fn add_priors(&mut self, m: &Measurements) {
        let priors: Vec<(usize, f64, f64, String)> = self
            .params
            .iter()
            .filter_map(|(name, pv)| {
                let p = &m.parameters[name];
                match (*pv, p.prior, p.sigma) {
                    (PVal::Var(col), Some(prior), Some(s)) => {
                        Some((col, prior * p.scale(), s * p.scale(), name.clone()))
                    }
                    _ => None,
                }
            })
            .collect();
        for (col, value, sigma, name) in priors {
            let origin = ResidualOrigin::Prior(name);
            self.push(Kind::Fix { col, value }, sigma, origin);
        }
    }

    fn add_pins(&mut self, pins: &[Pin]) -> Result<(), Error> {
        for pin in pins {
            let Some(&i) = self.corners.get(&pin.corner) else {
                return Err(Error::Model(format!(
                    "pin: corner {} is in no room",
                    pin.corner
                )));
            };
            if pin.sigma.is_nan() || pin.sigma <= 0.0 {
                return Err(Error::Model(format!(
                    "pin {}: sigma must be positive",
                    pin.corner
                )));
            }
            for axis in 0..2 {
                let kind = Kind::Fix {
                    col: 2 * i + axis,
                    value: pin.at[axis],
                };
                self.push(kind, pin.sigma, ResidualOrigin::Pin(pin.corner.clone()));
            }
        }
        Ok(())
    }

    /// Corners the evidence holds, at the starting point, no better than a sketch prior of
    /// `sigma` would. A ridge of 1e-6 per m^2 keeps the information matrix invertible; a direction
    /// nothing measures then reads a variance near 1e6 m^2.
    fn loose_corners(&self, sigma: f64) -> Vec<usize> {
        let mut r = Vec::new();
        let mut jac = Jac::default();
        self.eval(&self.x0, &mut r, Some(&mut jac));
        let (a, _) = crate::solve::normal_equations(&jac, &r, self.n);
        let n = a.nrows();
        let cov = crate::solve::covariance(a + nalgebra::DMatrix::identity(n, n) * 1e-6);
        let mut out: Vec<usize> = self
            .corners
            .values()
            .copied()
            .filter(|&i| cov[(2 * i, 2 * i)].max(cov[(2 * i + 1, 2 * i + 1)]) > sigma * sigma)
            .collect();
        out.sort_unstable();
        out
    }

    fn add_sketch(&mut self, m: &Measurements, sigma: f64, held: impl Fn(usize) -> bool) {
        let corners: Vec<(String, usize)> = self
            .corners
            .iter()
            .filter(|&(_, &i)| held(i))
            .map(|(c, &i)| (c.clone(), i))
            .collect();
        for (c, i) in corners {
            for axis in 0..2 {
                let kind = Kind::Fix {
                    col: 2 * i + axis,
                    value: m.sketch[&c][axis],
                };
                self.push(kind, sigma, ResidualOrigin::Sketch(c.clone()));
            }
        }
    }

    pub fn corner(x: &[f64], c: usize) -> [f64; 2] {
        [x[2 * c], x[2 * c + 1]]
    }

    /// Unit normal of a face pointing out of its room.
    pub fn normal_out(&self, x: &[f64], face: &FaceIx) -> [f64; 2] {
        let n = line_normal(Self::corner(x, face.a), Self::corner(x, face.b));
        let s = out_sign(face.fwd);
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
        let mut g: Vec<(usize, f64)> = Vec::with_capacity(16);
        for res in &self.residuals {
            g.clear();
            let f = eval_kind(&res.kind, x, &mut g);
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

fn out_sign(fwd: bool) -> f64 {
    if fwd {
        -1.0
    } else {
        1.0
    }
}

fn push2(g: &mut Vec<(usize, f64)>, c: usize, v: [f64; 2]) {
    g.push((2 * c, v[0]));
    g.push((2 * c + 1, v[1]));
}

/// Value of one residual before whitening, with its gradient appended to `g`.
fn eval_kind(k: &Kind, x: &[f64], g: &mut Vec<(usize, f64)>) -> f64 {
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
            k,
        } => {
            let (pa, pb, po) = (p(la), p(lb), p(o));
            let (q0, q1) = (p(q[0]), p(q[1]));
            let pq = [(q0[0] + q1[0]) / 2.0, (q0[1] + q1[1]) / 2.0];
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
                Sign::Out { fwd } => out_sign(fwd),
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
            for qi in q {
                push2(g, qi, [s * nn[0] / 2.0, s * nn[1] / 2.0]);
            }
            push2(g, o, [-s * nn[0], -s * nn[1]]);
            if let PVal::Var(col) = off {
                g.push((col, -k));
            }
            s * dist - k * off.get(x)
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
                sign: Sign::Out { fwd: true },
                o: 0,
                q: [2, 2],
                off: PVal::Var(9),
                k: 0.5,
            },
            Kind::Offset {
                la: 1,
                lb: 2,
                sign: Sign::Abs,
                o: 2,
                q: [3, 0],
                off: PVal::Const(0.4),
                k: 1.0,
            },
            Kind::Segment {
                col: 9,
                nm: [0.6, 0.8],
                c1: 0.7,
                q: 3,
            },
        ];
        for k in &kinds {
            let mut g = Vec::new();
            eval_kind(k, &x, &mut g);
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
                let fp = eval_kind(k, &xp, &mut tmp);
                let fm = eval_kind(k, &xm, &mut tmp);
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
