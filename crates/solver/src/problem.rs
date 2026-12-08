//! Compiles `Measurements` into unknowns and weighted residuals.
//!
//! Unknowns, in order: x and y of every node but the origin, which is held at (0, 0); each
//! estimated parameter (metres or radians); and `[rotation, scale, offset x, offset y]` of each
//! image source with readings in the solve.
//!
//! Derived, never unknowns: a wall's faces, half its thickness either side of its centreline,
//! and a room's corner at a node, where the room-side faces of its two walls there meet.

use indexmap::IndexMap;

use crate::jet::{Ctx, Plain, Real, Seed, Val};
use crate::model::*;
use crate::Error;

/// Sigma, in metres, that holds every node at its sketch position, so that a first sketch solves
/// while readings dominate.
pub const SKETCH_SIGMA: f64 = 1.0;

/// `1 - cos` of the angle between two walls' room-side normals under which the walls count as in
/// line: the corner is then the node projected onto their faces.
const IN_LINE: f64 = 1e-12;

type V2<S> = [S; 2];

fn sub<S: Real>(a: V2<S>, b: V2<S>) -> V2<S> {
    [a[0] - b[0], a[1] - b[1]]
}

fn add<S: Real>(a: V2<S>, b: V2<S>) -> V2<S> {
    [a[0] + b[0], a[1] + b[1]]
}

fn scale<S: Real>(a: V2<S>, k: S) -> V2<S> {
    [a[0] * k, a[1] * k]
}

fn dot<S: Real>(a: V2<S>, b: V2<S>) -> S {
    a[0] * b[0] + a[1] * b[1]
}

fn norm<S: Real>(a: V2<S>) -> S {
    dot(a, a).sqrt()
}

fn left<S: Real>(a: V2<S>) -> V2<S> {
    [-a[1], a[0]]
}

/// A wall face as a line: a point on it, and the unit normal pointing into the room.
#[derive(Clone, Copy)]
struct Line<S> {
    p: V2<S>,
    m: V2<S>,
}

impl<S: Real> Line<S> {
    fn distance(&self, q: V2<S>) -> S {
        dot(self.m, sub(q, self.p))
    }
}

#[derive(Clone, Debug)]
pub(crate) struct WallG {
    pub a: usize,
    pub b: usize,
    /// Thickness in metres; zero for a virtual wall.
    pub t: Val,
}

#[derive(Clone, Debug)]
pub(crate) struct RoomG {
    pub nodes: Vec<usize>,
    /// `walls[k]` joins `nodes[k]` and `nodes[k + 1]`.
    pub walls: Vec<usize>,
    /// `+1` when the room lies left of `walls[k]` walked from its first node.
    pub sides: Vec<f64>,
}

/// A room's corner: room index and position in its node loop.
pub(crate) type CornerIx = (usize, usize);

/// The floor's geometry over the unknowns.
pub(crate) struct Geometry {
    pub nodes: IndexMap<String, [Val; 2]>,
    pub walls: IndexMap<String, WallG>,
    pub rooms: IndexMap<String, RoomG>,
}

impl Geometry {
    fn node<C: Ctx>(&self, c: &mut C, n: usize) -> V2<C::S> {
        let [x, y] = self.nodes[n];
        [x.get(c), y.get(c)]
    }

    /// A wall's first node and left unit normal.
    fn wall_frame<C: Ctx>(&self, c: &mut C, w: usize) -> (V2<C::S>, V2<C::S>) {
        let wall = &self.walls[w];
        let (a, b) = (self.node(c, wall.a), self.node(c, wall.b));
        let d = sub(b, a);
        let u = scale(d, C::S::cst(1.0) / norm(d));
        (a, left(u))
    }

    /// The face of `rooms[r].walls[k]` on the room's side.
    fn face<C: Ctx>(&self, c: &mut C, r: usize, k: usize) -> Line<C::S> {
        let room = &self.rooms[r];
        let w = room.walls[k];
        let (a, nl) = self.wall_frame(c, w);
        let m = scale(nl, C::S::cst(room.sides[k]));
        let h = self.walls[w].t.get(c) * 0.5;
        Line {
            p: add(a, scale(m, h)),
            m,
        }
    }

    /// The room's corner at `nodes[k]`: where the room-side faces of its walls there meet, or the
    /// node projected onto the faces where the walls are in line.
    fn corner<C: Ctx>(&self, c: &mut C, (r, k): CornerIx) -> V2<C::S> {
        let room = &self.rooms[r];
        let km = (k + room.nodes.len() - 1) % room.nodes.len();
        let n = self.node(c, room.nodes[k]);
        let normal = |c: &mut C, j: usize| {
            let w = room.walls[j];
            let (_, nl) = self.wall_frame(c, w);
            let m = scale(nl, C::S::cst(room.sides[j]));
            (m, self.walls[w].t.get(c) * 0.5)
        };
        let (m1, h1) = normal(c, km);
        let (m2, h2) = normal(c, k);
        let cos = dot(m1, m2);
        let mean = (h1 + h2) * 0.5;
        let half_diff = (h1 - h2) * 0.5;
        let bisect = if (cos + 1.0).val() > IN_LINE {
            scale(add(m1, m2), C::S::cst(1.0) / (cos + 1.0))
        } else {
            m1
        };
        let mut v = scale(bisect, mean);
        if (C::S::cst(1.0) - cos).val() > IN_LINE {
            let split = scale(sub(m1, m2), C::S::cst(1.0) / (C::S::cst(1.0) - cos));
            v = add(v, scale(split, half_diff));
        }
        add(n, v)
    }

    /// The length of a room's side on `walls[k]`: from its corner at `nodes[k]` to its corner at
    /// `nodes[k + 1]`, along the wall.
    fn side<C: Ctx>(&self, c: &mut C, r: usize, k: usize) -> C::S {
        let room = &self.rooms[r];
        let k1 = (k + 1) % room.nodes.len();
        let p = self.corner(c, (r, k));
        let q = self.corner(c, (r, k1));
        let (a, b) = (self.node(c, room.nodes[k]), self.node(c, room.nodes[k1]));
        let d = sub(b, a);
        dot(sub(q, p), d) / norm(d)
    }

    pub fn corner_ix(&self, corner: &Corner) -> Option<CornerIx> {
        let r = self.rooms.get_index_of(&corner.room)?;
        let n = self.nodes.get_index_of(&corner.node)?;
        let k = self.rooms[r].nodes.iter().position(|&x| x == n)?;
        Some((r, k))
    }

    pub fn face_ix(&self, face: &FaceRef) -> Option<(usize, usize)> {
        let r = self.rooms.get_index_of(&face.room)?;
        let w = self.walls.get_index_of(&face.wall)?;
        let k = self.rooms[r].walls.iter().position(|&x| x == w)?;
        Some((r, k))
    }
}

/// What a solved quantity measures.
#[derive(Clone, Copy, Debug)]
pub(crate) enum Quantity {
    Corner(CornerIx, usize),
    Side(usize, usize),
    Distance(CornerIx, CornerIx),
}

#[derive(Clone, Copy, Debug)]
pub(crate) enum Target {
    Corner(CornerIx),
    Node(usize),
}

#[derive(Clone, Copy, Debug)]
pub(crate) enum Kind {
    /// `x[col] - value`
    Fix { col: usize, value: f64 },
    /// The change along `axis` from a wall's first node to its other node.
    Level { wall: usize, axis: usize },
    /// `d.x sin t - d.y cos t` for the wall's `d`, with `t = theta + plus`.
    Angle { wall: usize, theta: Val, plus: f64 },
    /// Node `end` of `wall` from the centreline of `line`.
    OnLine {
        line: usize,
        wall: usize,
        end: usize,
    },
    /// Face `b`'s point at its wall's node `end`, from face `a`.
    Flush {
        a: (usize, usize),
        b: (usize, usize),
        end: usize,
    },
    /// `|b - a| - value` between two corners.
    Distance {
        a: CornerIx,
        b: CornerIx,
        value: f64,
    },
    /// The pixel carried into the plan, less the target, along `axis`.
    Pick {
        tf: usize,
        at: Target,
        px: [f64; 2],
        axis: usize,
    },
    /// The pixel carried into the plan, from the face.
    Segment {
        tf: usize,
        face: (usize, usize),
        px: [f64; 2],
    },
}

/// Where a residual comes from, for reports.
#[derive(Clone, Debug, PartialEq)]
pub enum ResidualOrigin {
    Sketch(String),
    /// A node held at a point by [`SolveOptions::pins`].
    Pin(String),
    Parameter(String),
    /// Index into `constraints`.
    Constraint(usize),
    Dimension(String),
    Pick {
        source: String,
        index: usize,
    },
    Segment {
        source: String,
        index: usize,
    },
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
    /// Picks and segments of `plan_image` sources.
    pub plan_image: bool,
    /// Nodes held at a point, each at its own sigma.
    pub pins: Vec<Pin>,
}

impl Default for SolveOptions {
    fn default() -> Self {
        SolveOptions {
            plan_image: true,
            pins: Vec::new(),
        }
    }
}

/// A node held at `at`, in metres, with sigma `sigma`. The survey editor holds a dragged node
/// at the pointer this way.
#[derive(Clone, Debug, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Pin {
    pub node: String,
    pub at: [f64; 2],
    pub sigma: f64,
}

/// Row-compressed Jacobian.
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
    pub geo: Geometry,
    /// Every parameter with a value, in solver units: estimated (`Var`) or held (`Const`).
    pub params: IndexMap<String, Val>,
    /// Base column of each image source's transform in the solve.
    pub transforms: IndexMap<String, usize>,
    pub n: usize,
    pub x0: Vec<f64>,
    pub residuals: Vec<Residual>,
}

fn applies(m: &Measurements, opt: &SolveOptions, source: &str) -> bool {
    opt.plan_image || m.source_kind(source) != Some(SourceKind::PlanImage)
}

impl Problem {
    pub fn build(m: &Measurements, opt: &SolveOptions) -> Result<Problem, Error> {
        let (_, floor) = m.floor();
        let mut x0 = Vec::new();
        let mut nodes = IndexMap::new();
        for (id, n) in &floor.nodes {
            let v = if *id == m.origin {
                [Val::Const(0.0), Val::Const(0.0)]
            } else {
                x0.extend(n.at);
                [Val::Var(x0.len() - 2), Val::Var(x0.len() - 1)]
            };
            nodes.insert(id.clone(), v);
        }
        let params = index_parameters(m, floor, &mut x0);
        let walls: IndexMap<String, WallG> = floor
            .walls
            .iter()
            .map(|(id, w)| {
                let t = w.thickness.as_ref().map_or(Val::Const(0.0), |t| params[t]);
                let wall = WallG {
                    a: nodes.get_index_of(&w.nodes[0]).unwrap(),
                    b: nodes.get_index_of(&w.nodes[1]).unwrap(),
                    t,
                };
                (id.clone(), wall)
            })
            .collect();
        let sides = m.room_sides(floor)?;
        let rooms = floor
            .rooms
            .iter()
            .map(|(rid, r)| {
                let k = r.nodes.len();
                let mut g = RoomG {
                    nodes: r
                        .nodes
                        .iter()
                        .map(|n| nodes.get_index_of(n).unwrap())
                        .collect(),
                    walls: vec![],
                    sides: vec![],
                };
                for i in 0..k {
                    let w = wall_between(floor, &r.nodes[i], &r.nodes[(i + 1) % k]).unwrap();
                    g.walls.push(walls.get_index_of(w).unwrap());
                    let side = sides[w.as_str()].iter().find(|(x, _)| x == rid).unwrap().1;
                    g.sides.push(side);
                }
                (rid.clone(), g)
            })
            .collect();
        let mut transforms = IndexMap::new();
        for (id, s) in &m.sources {
            let used = !s.picks.is_empty() || !s.segments.is_empty();
            if let (Some(t), true, true) = (&s.transform, used, applies(m, opt, id)) {
                transforms.insert(id.clone(), x0.len());
                x0.extend([
                    t.rotation_deg.to_radians(),
                    t.scale,
                    t.offset[0],
                    t.offset[1],
                ]);
            }
        }
        let mut p = Problem {
            geo: Geometry {
                nodes,
                walls,
                rooms,
            },
            params,
            transforms,
            n: x0.len(),
            x0,
            residuals: Vec::new(),
        };
        p.add_constraints(m);
        p.add_dimensions(m);
        p.add_parameters(m);
        p.add_images(m);
        p.add_sketch(floor);
        p.add_pins(m, &opt.pins)?;
        Ok(p)
    }

    fn push(&mut self, kind: Kind, sigma: f64, origin: ResidualOrigin) {
        self.residuals.push(Residual {
            kind,
            sigma,
            origin,
        });
    }

    fn wall(&self, id: &str) -> usize {
        self.geo.walls.get_index_of(id).unwrap()
    }

    fn add_constraints(&mut self, m: &Measurements) {
        for (i, c) in m.constraints.iter().enumerate() {
            let sigma = c.sigma().unwrap_or(m.settings.constraint_sigma);
            let origin = ResidualOrigin::Constraint(i);
            let kinds: Vec<Kind> = match c {
                Constraint::Horizontal { wall, .. } => vec![Kind::Level {
                    wall: self.wall(wall),
                    axis: 1,
                }],
                Constraint::Vertical { wall, .. } => vec![Kind::Level {
                    wall: self.wall(wall),
                    axis: 0,
                }],
                Constraint::Angle {
                    wall,
                    parameter,
                    plus_deg,
                    ..
                } => vec![Kind::Angle {
                    wall: self.wall(wall),
                    theta: self.params[parameter],
                    plus: plus_deg.unwrap_or(0.0).to_radians(),
                }],
                Constraint::Collinear { walls, .. } => (0..2)
                    .map(|end| Kind::OnLine {
                        line: self.wall(&walls[0]),
                        wall: self.wall(&walls[1]),
                        end,
                    })
                    .collect(),
                Constraint::Flush { faces, .. } => {
                    let a = self.geo.face_ix(&faces[0]).unwrap();
                    let b = self.geo.face_ix(&faces[1]).unwrap();
                    (0..2).map(|end| Kind::Flush { a, b, end }).collect()
                }
            };
            for k in kinds {
                self.push(k, sigma, origin.clone());
            }
        }
    }

    fn add_dimensions(&mut self, m: &Measurements) {
        for (id, d) in &m.dimensions {
            let kind = Kind::Distance {
                a: self.geo.corner_ix(&d.from).unwrap(),
                b: self.geo.corner_ix(&d.to).unwrap(),
                value: d.value,
            };
            let sigma = m.reading_sigma(d.sigma, &d.source).unwrap();
            self.push(kind, sigma, ResidualOrigin::Dimension(id.clone()));
        }
    }

    fn add_parameters(&mut self, m: &Measurements) {
        for (id, p) in &m.parameters {
            if let (Some(Val::Var(col)), Some(v), Some(src)) =
                (self.params.get(id).copied(), p.value, &p.source)
            {
                let sigma = m.reading_sigma(p.sigma, src).unwrap() * p.scale();
                let kind = Kind::Fix {
                    col,
                    value: v * p.scale(),
                };
                self.push(kind, sigma, ResidualOrigin::Parameter(id.clone()));
            }
        }
    }

    fn add_images(&mut self, m: &Measurements) {
        for (id, s) in &m.sources {
            let Some(&tf) = self.transforms.get(id) else {
                continue;
            };
            let sigma = s.sigma.unwrap();
            for (index, pick) in s.picks.iter().enumerate() {
                let at = match &pick.at.room {
                    Some(room) => Target::Corner(
                        self.geo
                            .corner_ix(&Corner {
                                room: room.clone(),
                                node: pick.at.node.clone(),
                            })
                            .unwrap(),
                    ),
                    None => Target::Node(self.geo.nodes.get_index_of(&pick.at.node).unwrap()),
                };
                for axis in 0..2 {
                    let kind = Kind::Pick {
                        tf,
                        at,
                        px: pick.px,
                        axis,
                    };
                    let origin = ResidualOrigin::Pick {
                        source: id.clone(),
                        index,
                    };
                    self.push(kind, sigma, origin);
                }
            }
            for (index, seg) in s.segments.iter().enumerate() {
                let face = self.geo.face_ix(&seg.face).unwrap();
                for px in [seg.a, seg.b] {
                    let origin = ResidualOrigin::Segment {
                        source: id.clone(),
                        index,
                    };
                    self.push(Kind::Segment { tf, face, px }, sigma, origin);
                }
            }
        }
    }

    fn add_sketch(&mut self, floor: &Floor) {
        let held: Vec<(String, [Val; 2])> = self
            .geo
            .nodes
            .iter()
            .map(|(id, v)| (id.clone(), *v))
            .collect();
        for (id, v) in held {
            for axis in 0..2 {
                if let Val::Var(col) = v[axis] {
                    let kind = Kind::Fix {
                        col,
                        value: floor.nodes[&id].at[axis],
                    };
                    self.push(kind, SKETCH_SIGMA, ResidualOrigin::Sketch(id.clone()));
                }
            }
        }
    }

    fn add_pins(&mut self, m: &Measurements, pins: &[Pin]) -> Result<(), Error> {
        for pin in pins {
            let Some(v) = self.geo.nodes.get(&pin.node).copied() else {
                return Err(Error::Model(format!("pin: unknown node {}", pin.node)));
            };
            if pin.node == m.origin {
                return Err(Error::Model(format!(
                    "pin: node {} is the origin, held at (0, 0)",
                    pin.node
                )));
            }
            if pin.sigma.is_nan() || pin.sigma <= 0.0 || !pin.at.iter().all(|c| c.is_finite()) {
                return Err(Error::Model(format!(
                    "pin {}: needs a finite point and a positive sigma",
                    pin.node
                )));
            }
            for axis in 0..2 {
                if let Val::Var(col) = v[axis] {
                    let kind = Kind::Fix {
                        col,
                        value: pin.at[axis],
                    };
                    self.push(kind, pin.sigma, ResidualOrigin::Pin(pin.node.clone()));
                }
            }
        }
        Ok(())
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
        let mut g = Vec::with_capacity(crate::jet::N);
        for res in &self.residuals {
            match jac.as_deref_mut() {
                None => r.push(self.eval_kind(&res.kind, &mut Plain(x)) / res.sigma),
                Some(j) => {
                    let mut seed = Seed::new(x);
                    let v = self.eval_kind(&res.kind, &mut seed);
                    r.push(v.v / res.sigma);
                    g.clear();
                    seed.scatter(&v, &mut g);
                    for &(c, d) in &g {
                        j.cols.push(c);
                        j.vals.push(d / res.sigma);
                    }
                    j.indptr.push(j.cols.len());
                }
            }
        }
    }

    /// A transform's pixel carried into the plan.
    fn carry<C: Ctx>(c: &mut C, tf: usize, px: [f64; 2]) -> V2<C::S> {
        let (phi, s, ox, oy) = (c.var(tf), c.var(tf + 1), c.var(tf + 2), c.var(tf + 3));
        let (sn, cs) = (phi.sin(), phi.cos());
        let (u, v) = (px[0], -px[1]);
        [ox + s * (cs * u - sn * v), oy + s * (sn * u + cs * v)]
    }

    fn target<C: Ctx>(&self, c: &mut C, t: Target) -> V2<C::S> {
        match t {
            Target::Corner(ix) => self.geo.corner(c, ix),
            Target::Node(n) => self.geo.node(c, n),
        }
    }

    pub(crate) fn eval_kind<C: Ctx>(&self, k: &Kind, c: &mut C) -> C::S {
        let geo = &self.geo;
        match *k {
            Kind::Fix { col, value } => c.var(col) - value,
            Kind::Level { wall, axis } => {
                let w = &geo.walls[wall];
                geo.node(c, w.b)[axis] - geo.node(c, w.a)[axis]
            }
            Kind::Angle { wall, theta, plus } => {
                let w = &geo.walls[wall];
                let d = sub(geo.node(c, w.b), geo.node(c, w.a));
                let t = theta.get(c) + plus;
                d[0] * t.sin() - d[1] * t.cos()
            }
            Kind::OnLine { line, wall, end } => {
                let (a, nl) = geo.wall_frame(c, line);
                let w = &geo.walls[wall];
                let q = geo.node(c, if end == 0 { w.a } else { w.b });
                dot(nl, sub(q, a))
            }
            Kind::Flush { a, b, end } => {
                let fa = geo.face(c, a.0, a.1);
                let fb = geo.face(c, b.0, b.1);
                let w = &geo.walls[geo.rooms[b.0].walls[b.1]];
                let n = geo.node(c, if end == 0 { w.a } else { w.b });
                let q = add(n, scale(fb.m, dot(fb.m, sub(fb.p, n))));
                fa.distance(q)
            }
            Kind::Distance { a, b, value } => {
                let d = sub(geo.corner(c, b), geo.corner(c, a));
                norm(d) - value
            }
            Kind::Pick { tf, at, px, axis } => {
                let p = Self::carry(c, tf, px);
                p[axis] - self.target(c, at)[axis]
            }
            Kind::Segment { tf, face, px } => {
                let p = Self::carry(c, tf, px);
                geo.face(c, face.0, face.1).distance(p)
            }
        }
    }

    pub(crate) fn eval_quantity<C: Ctx>(&self, q: Quantity, c: &mut C) -> C::S {
        match q {
            Quantity::Corner(ix, axis) => self.geo.corner(c, ix)[axis],
            Quantity::Side(r, k) => self.geo.side(c, r, k),
            Quantity::Distance(a, b) => norm(sub(self.geo.corner(c, b), self.geo.corner(c, a))),
        }
    }

    /// A quantity's value at `x`, and its gradient.
    pub(crate) fn quantity(&self, x: &[f64], q: Quantity) -> (f64, Vec<(usize, f64)>) {
        let mut seed = Seed::new(x);
        let v = self.eval_quantity(q, &mut seed);
        let mut g = Vec::new();
        seed.scatter(&v, &mut g);
        (v.v, g)
    }

    pub(crate) fn value(&self, x: &[f64], q: Quantity) -> f64 {
        self.eval_quantity(q, &mut Plain(x))
    }
}

/// A parameter is estimated when geometry uses it (a wall's thickness, an angle) or it has a
/// reading; otherwise it is held at `initial`, if it has one. Appends each estimated parameter's
/// start to `x0`.
fn index_parameters(m: &Measurements, floor: &Floor, x0: &mut Vec<f64>) -> IndexMap<String, Val> {
    let mut used: Vec<&str> = floor
        .walls
        .values()
        .filter_map(|w| w.thickness.as_deref())
        .collect();
    used.extend(m.constraints.iter().filter_map(|c| match c {
        Constraint::Angle { parameter, .. } => Some(parameter.as_str()),
        _ => None,
    }));
    let mut params = IndexMap::new();
    for (id, p) in &m.parameters {
        let k = p.scale();
        let start = p.value.or(p.initial);
        let v = match (used.contains(&id.as_str()) || p.value.is_some(), start) {
            (true, Some(s)) => {
                x0.push(s * k);
                Val::Var(x0.len() - 1)
            }
            (false, Some(s)) => Val::Const(s * k),
            (_, None) => continue,
        };
        params.insert(id.clone(), v);
    }
    params
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Room `r1` west, `r2` east of its lower east wall, outdoor `r3` north of `r2`. `r1`'s east
    /// side is two walls of different thickness held flush, each ending at its own node on `r2`'s
    /// north wall; `r3` is closed by virtual walls. Every residual kind appears.
    fn sample() -> Measurements {
        let text = serde_json::json!({
            "name": "sample", "origin": "a",
            "settings": {"complete_sigma": 0.05, "constraint_sigma": 0.002},
            "sources": {
                "tape": {"kind": "tape", "sigma": 0.01},
                "site": {"kind": "site"},
                "map": {"kind": "occupancy_map", "image": "m.png", "sigma": 0.1,
                        "transform": {"rotation_deg": 3.0, "scale": 0.05, "offset": [-1.0, 2.0]},
                        "picks": [{"at": {"room": "r1", "node": "c"}, "px": [80, 30]},
                                  {"at": {"node": "e1"}, "px": [10, 70]}],
                        "segments": [{"face": {"room": "r3", "wall": "w_hf"}, "a": [5, 5], "b": [60, 8]}]}
            },
            "parameters": {
                "t1": {"value": 0.3, "source": "tape"},
                "t2": {"value": 0.1, "source": "tape"},
                "skew": {"unit": "deg", "initial": 91.0},
                "h": {"value": 2.4, "source": "tape"}
            },
            "floors": {"f": {
                "name": "F", "elevation": 0, "height": "h",
                "nodes": {
                    "a": {"at": [0, 0]}, "b": {"at": [4.02, 0.03]}, "e1": {"at": [4.01, -0.98]},
                    "e2": {"at": [3.88, -1.02]}, "c": {"at": [3.93, -3.05]}, "d": {"at": [0.04, -2.96]},
                    "f": {"at": [6.02, -1.01]}, "g": {"at": [5.97, -3.02]}, "h": {"at": [6.05, 0.02]}
                },
                "walls": {
                    "w_ab": {"nodes": ["a", "b"], "thickness": "t1", "beyond": "outside"},
                    "w_be1": {"nodes": ["b", "e1"], "thickness": "t1"},
                    "w_e1e2": {"nodes": ["e1", "e2"], "thickness": "t1"},
                    "w_e2c": {"nodes": ["e2", "c"], "thickness": "t2"},
                    "w_cd": {"nodes": ["c", "d"], "thickness": "t1", "beyond": "outside"},
                    "w_da": {"nodes": ["d", "a"], "thickness": "t1", "beyond": "outside"},
                    "w_e1f": {"nodes": ["e1", "f"], "thickness": "t1"},
                    "w_fg": {"nodes": ["f", "g"], "thickness": "t1", "beyond": "outside"},
                    "w_gc": {"nodes": ["g", "c"], "thickness": "t1", "beyond": "outside"},
                    "w_bh": {"nodes": ["b", "h"], "kind": "virtual", "beyond": "outside"},
                    "w_hf": {"nodes": ["h", "f"], "kind": "virtual", "beyond": "outside"}
                },
                "rooms": {
                    "r1": {"name": "R1", "kind": "indoor", "nodes": ["a", "b", "e1", "e2", "c", "d"]},
                    "r2": {"name": "R2", "kind": "indoor", "nodes": ["e2", "e1", "f", "g", "c"]},
                    "r3": {"name": "R3", "kind": "outdoor", "nodes": ["b", "h", "f", "e1"]}
                }
            }},
            "constraints": [
                {"kind": "horizontal", "wall": "w_ab", "source": "site"},
                {"kind": "vertical", "wall": "w_be1", "source": "site"},
                {"kind": "angle", "wall": "w_da", "parameter": "skew", "plus_deg": 180, "source": "site"},
                {"kind": "collinear", "walls": ["w_e1f", "w_e1e2"], "source": "site"},
                {"kind": "collinear", "walls": ["w_cd", "w_gc"], "source": "site"},
                {"kind": "collinear", "walls": ["w_ab", "w_bh"], "source": "site"},
                {"kind": "flush", "faces": [{"room": "r1", "wall": "w_be1"}, {"room": "r1", "wall": "w_e2c"}], "source": "site"}
            ],
            "dimensions": {
                "d1": {"from": {"room": "r1", "node": "a"}, "to": {"room": "r1", "node": "b"}, "value": 3.8, "source": "tape"},
                "d2": {"from": {"room": "r1", "node": "e2"}, "to": {"room": "r2", "node": "g"}, "value": 2.5, "source": "tape"}
            }
        });
        Measurements::from_json(&text.to_string()).unwrap()
    }

    /// Analytic gradients of every residual against central differences.
    #[test]
    fn gradients_match_finite_differences() {
        let m = sample();
        let p = Problem::build(&m, &SolveOptions::default()).unwrap();
        let mut x = p.x0.clone();
        for (i, xi) in x.iter_mut().enumerate() {
            *xi += 0.01 * ((i * 7 % 5) as f64 - 2.0);
        }
        let mut kinds_seen = std::collections::HashSet::new();
        for res in &p.residuals {
            kinds_seen.insert(std::mem::discriminant(&res.kind));
            let mut seed = Seed::new(&x);
            let v = p.eval_kind(&res.kind, &mut seed);
            let mut g = Vec::new();
            seed.scatter(&v, &mut g);
            let mut dense = vec![0.0; x.len()];
            for (c, d) in g {
                dense[c] += d;
            }
            for i in 0..x.len() {
                let h = 1e-6;
                let (mut xp, mut xm) = (x.clone(), x.clone());
                xp[i] += h;
                xm[i] -= h;
                let fp = p.eval_kind(&res.kind, &mut Plain(&xp));
                let fm = p.eval_kind(&res.kind, &mut Plain(&xm));
                let fd = (fp - fm) / (2.0 * h);
                assert!(
                    (fd - dense[i]).abs() < 1e-6 * (1.0 + fd.abs()),
                    "{:?} column {i}: analytic {} numeric {fd}",
                    res.kind,
                    dense[i]
                );
            }
        }
        assert_eq!(kinds_seen.len(), 8, "every residual kind is exercised");
    }

    /// The sample with its nodes on their true positions.
    fn exact(p: &Problem) -> Vec<f64> {
        let mut x = p.x0.clone();
        let at = [
            ("b", [4.0, 0.0]),
            ("e1", [4.0, -1.0]),
            ("e2", [3.9, -1.0]),
            ("c", [3.9, -3.0]),
            ("d", [0.0, -3.0]),
            ("f", [6.0, -1.0]),
            ("g", [6.0, -3.0]),
            ("h", [6.0, 0.0]),
        ];
        for (id, v) in at {
            for axis in 0..2 {
                if let Val::Var(c) = p.geo.nodes[id][axis] {
                    x[c] = v[axis];
                }
            }
        }
        x
    }

    fn corner(p: &Problem, x: &[f64], room: &str, node: &str) -> [f64; 2] {
        let c = Corner {
            room: room.into(),
            node: node.into(),
        };
        let ix = p.geo.corner_ix(&c).unwrap();
        [
            p.value(x, Quantity::Corner(ix, 0)),
            p.value(x, Quantity::Corner(ix, 1)),
        ]
    }

    fn near(a: [f64; 2], b: [f64; 2]) -> bool {
        (a[0] - b[0]).abs() < 1e-12 && (a[1] - b[1]).abs() < 1e-12
    }

    /// Where two walls are in line, the corner is the node projected onto their faces.
    #[test]
    fn an_in_line_corner_is_the_node_on_the_face() {
        let p = Problem::build(&sample(), &SolveOptions::default()).unwrap();
        let x = exact(&p);
        let c = corner(&p, &x, "r2", "e1");
        assert!(near(c, [4.0, -1.15]), "{c:?}");
    }

    /// Flush walls of different thickness, each ending at its own node on the wall that crosses
    /// them, give their room one corner at both nodes.
    #[test]
    fn flush_walls_meet_their_room_at_one_point() {
        let p = Problem::build(&sample(), &SolveOptions::default()).unwrap();
        let x = exact(&p);
        let (c1, c2) = (corner(&p, &x, "r1", "e1"), corner(&p, &x, "r1", "e2"));
        assert!(near(c1, [3.85, -0.85]), "{c1:?}");
        assert!(near(c2, [3.85, -0.85]), "{c2:?}");
    }

    /// An outdoor room's corners lie on the outer faces of the walls it lies against, and on the
    /// line of a virtual wall.
    #[test]
    fn an_outdoor_room_lies_on_outer_faces() {
        let p = Problem::build(&sample(), &SolveOptions::default()).unwrap();
        let x = exact(&p);
        assert!(near(corner(&p, &x, "r3", "e1"), [4.15, -0.85]));
        assert!(near(corner(&p, &x, "r3", "b"), [4.15, 0.0]));
        assert!(near(corner(&p, &x, "r3", "h"), [6.0, 0.0]));
        assert!(near(corner(&p, &x, "r3", "f"), [6.0, -0.85]));
    }
}
