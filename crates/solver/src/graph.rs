//! Wall centreline graph: shared nodes and walls built from the solved inner faces.
//!
//! 1. Each face's line moves outwards by half its wall thickness.
//! 2. Neighbouring lines of a room intersect at its centreline corners.
//! 3. Corners within [`MERGE`] of each other become one node.
//! 4. A node within [`MERGE`] of another room's centreline edge splits that edge (T-junction).
//!
//! Each centreline edge between two nodes is one wall; the faces either side of it are its faces.

use indexmap::IndexMap;

use crate::model::*;
use crate::plan::{param_value, signed_area};
use crate::solve::Solution;

type P = [f64; 2];

/// Corners nearer than this are one node; a node nearer than this to an edge splits it.
pub const MERGE: f64 = 0.02;

/// Two lines closer than this in direction (radians, as a sine) run straight on.
const PARALLEL: f64 = 1e-3;

#[derive(Debug, Clone, PartialEq)]
pub struct Wall {
    pub a: String,
    pub b: String,
    pub thickness: f64,
    pub kind: FaceKind,
    /// Faces on either side, in `measurements.json` order.
    pub faces: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct Graph {
    pub nodes: IndexMap<String, P>,
    pub walls: IndexMap<String, Wall>,
    /// Each room's centreline ring of node ids, clockwise, T-junction nodes included.
    pub rooms: IndexMap<String, Vec<String>>,
}

impl Graph {
    /// The wall joining two nodes, in either direction.
    pub fn wall_between(&self, u: &str, v: &str) -> Option<(&String, &Wall)> {
        self.walls
            .iter()
            .find(|(_, w)| (w.a == u && w.b == v) || (w.a == v && w.b == u))
    }
}

fn sub(a: P, b: P) -> P {
    [a[0] - b[0], a[1] - b[1]]
}

fn add(a: P, b: P) -> P {
    [a[0] + b[0], a[1] + b[1]]
}

fn mul(a: P, k: f64) -> P {
    [a[0] * k, a[1] * k]
}

fn dot(a: P, b: P) -> f64 {
    a[0] * b[0] + a[1] * b[1]
}

fn cross(a: P, b: P) -> f64 {
    a[0] * b[1] - a[1] * b[0]
}

fn dist(a: P, b: P) -> f64 {
    (a[0] - b[0]).hypot(a[1] - b[1])
}

fn unit(d: P) -> P {
    mul(d, 1.0 / d[0].hypot(d[1]))
}

/// A line through `p` along the unit vector `d`.
#[derive(Clone, Copy)]
struct Line {
    p: P,
    d: P,
}

impl Line {
    fn meet(&self, o: &Line) -> Option<P> {
        let den = cross(self.d, o.d);
        if den.abs() < 1e-12 {
            return None;
        }
        let s = cross(sub(o.p, self.p), o.d) / den;
        Some(add(self.p, mul(self.d, s)))
    }

    fn foot(&self, q: P) -> P {
        add(self.p, mul(self.d, dot(sub(q, self.p), self.d)))
    }
}

/// The face between two corners of a room, in either direction.
pub fn face_between<'a>(m: &'a Measurements, a: &str, b: &str) -> Option<(&'a String, &'a Face)> {
    m.faces
        .iter()
        .find(|(_, f)| (f.from == a && f.to == b) || (f.from == b && f.to == a))
}

/// Solved thickness of a face's wall, or `None` for a face with no wall.
pub fn face_thickness(m: &Measurements, sol: &Solution, face: &Face) -> Option<f64> {
    face.thickness
        .as_deref()
        .and_then(|t| param_value(m, sol, t))
}

/// Outward unit normal of the room edge `a -> b`, for a room whose corners run clockwise on the
/// plan (x east, y south).
fn outward(a: P, b: P) -> P {
    let d = unit(sub(b, a));
    [d[1], -d[0]]
}

fn room_points(sol: &Solution, room: &Room) -> Vec<P> {
    room.corners
        .iter()
        .map(|c| sol.corner(c).unwrap())
        .collect()
}

/// Centreline of a face: its inner line moved outwards by half its thickness. A face with no wall
/// that lies on a walled face of another room (a `collinear` relation, the two facing each other)
/// takes that wall's centreline, moved inwards; any other face with no wall keeps its inner line.
fn centreline(m: &Measurements, sol: &Solution, face: &str) -> Line {
    let f = &m.faces[face];
    let (a, b) = side(m, sol, face);
    let (n, d) = (outward(a, b), unit(sub(b, a)));
    let h = match face_thickness(m, sol, f) {
        Some(t) => t / 2.0,
        None => -opposite_thickness(m, sol, face).unwrap_or(0.0) / 2.0,
    };
    Line {
        p: add(a, mul(n, h)),
        d,
    }
}

/// The face's corners in its room's clockwise order.
fn side(m: &Measurements, sol: &Solution, face: &str) -> (P, P) {
    let f = &m.faces[face];
    let room = &m.rooms[&f.room];
    let k = room.corners.len();
    let i = room.corners.iter().position(|c| *c == f.from).unwrap();
    let (a, b) = (sol.corner(&f.from).unwrap(), sol.corner(&f.to).unwrap());
    if room.corners[(i + 1) % k] == f.to {
        (a, b)
    } else {
        (b, a)
    }
}

fn opposite_thickness(m: &Measurements, sol: &Solution, face: &str) -> Option<f64> {
    m.constraints
        .iter()
        .filter(|c| c.basis != Basis::Candidate)
        .find_map(|c| match &c.relation {
            Relation::Collinear { faces } if faces.contains(&face.to_string()) => {
                let other = if faces[0] == face {
                    &faces[1]
                } else {
                    &faces[0]
                };
                face_thickness(m, sol, &m.faces[other])
            }
            _ => None,
        })
}

/// A room's centreline ring before merging: each point with the face of the edge that leaves it.
/// `None` marks the jog where a face runs straight on into one of another thickness.
fn room_ring(m: &Measurements, sol: &Solution, room: &Room) -> Vec<(P, Option<String>)> {
    let pts = room_points(sol, room);
    let k = pts.len();
    let faces: Vec<String> = (0..k)
        .map(|i| {
            let (id, _) = face_between(m, &room.corners[i], &room.corners[(i + 1) % k]).unwrap();
            id.clone()
        })
        .collect();
    let lines: Vec<Line> = faces.iter().map(|f| centreline(m, sol, f)).collect();
    let mut ring = Vec::with_capacity(k + 2);
    for i in 0..k {
        let (prev, next) = (&lines[(i + k - 1) % k], &lines[i]);
        let corner = pts[i];
        if cross(prev.d, next.d).abs() > PARALLEL || dot(prev.d, next.d) < 0.0 {
            let p = prev.meet(next).unwrap_or_else(|| next.foot(corner));
            ring.push((p, Some(faces[i].clone())));
            continue;
        }
        let (p1, p2) = (prev.foot(corner), next.foot(corner));
        if dist(p1, p2) < 1e-9 {
            ring.push((p2, Some(faces[i].clone())));
            continue;
        }
        let jog = jog_line(m, sol, room, i, prev, next, &faces);
        ring.push((prev.meet(&jog).unwrap_or(p1), None));
        ring.push((next.meet(&jog).unwrap_or(p2), Some(faces[i].clone())));
    }
    ring
}

/// Where the centreline steps between two walls of different thickness on one inner line. A
/// corner held on another face (`point_on_face`) steps along that face's centreline. Otherwise
/// the thicker wall turns the corner: the step lies half its thickness from the corner, on the
/// thinner wall's side.
fn jog_line(
    m: &Measurements,
    sol: &Solution,
    room: &Room,
    i: usize,
    prev: &Line,
    next: &Line,
    faces: &[String],
) -> Line {
    let corner_id = &room.corners[i];
    let held = m
        .constraints
        .iter()
        .filter(|c| c.basis != Basis::Candidate)
        .find_map(|c| match &c.relation {
            Relation::PointOnFace { point, face, .. }
                if point == corner_id && m.rooms[&m.faces[face].room].kind == RoomKind::Indoor =>
            {
                Some(face.clone())
            }
            _ => None,
        });
    if let Some(face) = held {
        return centreline(m, sol, &face);
    }
    let k = faces.len();
    let corner = sol.corner(corner_id).unwrap();
    let t = |f: &str| face_thickness(m, sol, &m.faces[f]).unwrap_or(0.0);
    let (t_prev, t_next) = (t(&faces[(i + k - 1) % k]), t(&faces[i]));
    let thin_side = if t_prev < t_next {
        mul(prev.d, -1.0)
    } else {
        next.d
    };
    Line {
        p: add(corner, mul(thin_side, t_prev.max(t_next) / 2.0)),
        d: [-prev.d[1], prev.d[0]],
    }
}

fn find(parent: &mut [usize], i: usize) -> usize {
    let mut r = i;
    while parent[r] != r {
        r = parent[r];
    }
    parent[i] = r;
    r
}

/// Single-linkage clusters of points within [`MERGE`], repeated on the cluster means until no two
/// means lie within it. Returns each point's cluster and the cluster means, in first-seen order.
fn merge(points: &[P]) -> (Vec<usize>, Vec<P>) {
    let n = points.len();
    let mut of: Vec<usize> = (0..n).collect();
    let mut centres = points.to_vec();
    loop {
        let c = centres.len();
        let mut parent: Vec<usize> = (0..c).collect();
        for i in 0..c {
            for j in i + 1..c {
                if dist(centres[i], centres[j]) < MERGE {
                    let (a, b) = (find(&mut parent, i), find(&mut parent, j));
                    if a != b {
                        parent[a.max(b)] = a.min(b);
                    }
                }
            }
        }
        let roots: Vec<usize> = (0..c).map(|i| find(&mut parent, i)).collect();
        let mut index: IndexMap<usize, usize> = IndexMap::new();
        for &r in &roots {
            let len = index.len();
            index.entry(r).or_insert(len);
        }
        if index.len() == c {
            return (of, centres);
        }
        let remap: Vec<usize> = roots.iter().map(|r| index[r]).collect();
        for o in of.iter_mut() {
            *o = remap[*o];
        }
        let mut sum = vec![[0.0, 0.0]; index.len()];
        let mut count = vec![0usize; index.len()];
        for (i, &o) in of.iter().enumerate() {
            sum[o] = add(sum[o], points[i]);
            count[o] += 1;
        }
        centres = sum
            .iter()
            .zip(&count)
            .map(|(s, &k)| mul(*s, 1.0 / k as f64))
            .collect();
    }
}

/// Inserts every node that lies within [`MERGE`] of an edge, strictly between its ends.
fn split_t_junctions(rings: &mut [Vec<(usize, Option<String>)>], nodes: &[P]) {
    for ring in rings.iter_mut() {
        let mut out = Vec::with_capacity(ring.len());
        let k = ring.len();
        for i in 0..k {
            let (u, tag) = ring[i].clone();
            let v = ring[(i + 1) % k].0;
            out.push((u, tag.clone()));
            let (pu, pv) = (nodes[u], nodes[v]);
            let len = dist(pu, pv);
            let d = mul(sub(pv, pu), 1.0 / len);
            let mut mid: Vec<(f64, usize)> = (0..nodes.len())
                .filter(|&w| w != u && w != v)
                .filter_map(|w| {
                    let q = sub(nodes[w], pu);
                    let t = dot(q, d);
                    let off = cross(d, q).abs();
                    (t > 0.0 && t < len && off < MERGE).then_some((t, w))
                })
                .collect();
            mid.sort_by(|a, b| a.0.total_cmp(&b.0));
            out.extend(mid.into_iter().map(|(_, w)| (w, tag.clone())));
        }
        *ring = out;
    }
}

fn kind_rank(k: FaceKind) -> u8 {
    match k {
        FaceKind::Exterior => 4,
        FaceKind::Party => 3,
        FaceKind::Stair => 2,
        FaceKind::Interior => 1,
        FaceKind::Open => 0,
    }
}

/// Builds the centreline graph of the indoor rooms on `floor`.
pub fn build(m: &Measurements, sol: &Solution, floor: &str) -> Graph {
    let rooms: Vec<(&String, &Room)> = m
        .rooms
        .iter()
        .filter(|(_, r)| r.kind == RoomKind::Indoor && r.floor == floor)
        .collect();
    let raw: Vec<Vec<(P, Option<String>)>> =
        rooms.iter().map(|(_, r)| room_ring(m, sol, r)).collect();
    let flat: Vec<P> = raw.iter().flatten().map(|(p, _)| *p).collect();
    let (of, centres) = merge(&flat);

    let mut k = 0;
    let mut rings: Vec<Vec<(usize, Option<String>)>> = raw
        .iter()
        .map(|ring| {
            let mut out: Vec<(usize, Option<String>)> = Vec::new();
            for (_, tag) in ring {
                let node = of[k];
                k += 1;
                match out.last_mut() {
                    Some(last) if last.0 == node => last.1 = tag.clone().or(last.1.take()),
                    _ => out.push((node, tag.clone())),
                }
            }
            if out.len() > 1 && out[0].0 == out.last().unwrap().0 {
                let (_, tag) = out.pop().unwrap();
                out[0].1 = out[0].1.take().or(tag);
            }
            out
        })
        .collect();
    split_t_junctions(&mut rings, &centres);

    // Nodes numbered in the order the rings first visit them.
    let mut number: IndexMap<usize, String> = IndexMap::new();
    for ring in &rings {
        for (n, _) in ring {
            let len = number.len();
            number
                .entry(*n)
                .or_insert_with(|| format!("n{:02}", len + 1));
        }
    }
    let nodes: IndexMap<String, P> = number
        .iter()
        .map(|(i, id)| (id.clone(), centres[*i]))
        .collect();

    // Walls: one per node pair, carrying every face that runs along it.
    let face_order: IndexMap<&str, usize> = m
        .faces
        .keys()
        .enumerate()
        .map(|(i, f)| (f.as_str(), i))
        .collect();
    let mut edges: IndexMap<(usize, usize), (usize, usize, Vec<String>)> = IndexMap::new();
    for ring in &rings {
        let n = ring.len();
        for i in 0..n {
            let (u, tag) = &ring[i];
            let v = ring[(i + 1) % n].0;
            let key = ((*u).min(v), (*u).max(v));
            let e = edges.entry(key).or_insert((*u, v, Vec::new()));
            if let Some(f) = tag {
                if !e.2.contains(f) {
                    e.2.push(f.clone());
                }
            }
        }
    }
    let mut pieces: IndexMap<String, Vec<Wall>> = IndexMap::new();
    for (_, (u, v, mut faces)) in edges {
        faces.sort_by_key(|f| face_order[f.as_str()]);
        let thickness = faces
            .iter()
            .filter_map(|f| face_thickness(m, sol, &m.faces[f]))
            .fold(None, |acc: Option<f64>, t| {
                Some(acc.map_or(t, |a| a.max(t)))
            });
        let Some(thickness) = thickness else { continue };
        let kind = faces
            .iter()
            .map(|f| m.faces[f].kind)
            .max_by_key(|k| kind_rank(*k))
            .unwrap();
        pieces.entry(faces.join("__")).or_default().push(Wall {
            a: number[&u].clone(),
            b: number[&v].clone(),
            thickness,
            kind,
            faces,
        });
    }
    // Where one set of faces carries several walls, the longest keeps the plain id and the others
    // take `_2`, `_3`, ... in ring order.
    let mut walls: IndexMap<String, Wall> = IndexMap::new();
    for (base, group) in pieces {
        let len = |w: &Wall| dist(nodes[&w.a], nodes[&w.b]);
        let longest = (0..group.len())
            .max_by(|&i, &j| len(&group[i]).total_cmp(&len(&group[j])))
            .unwrap();
        let mut n = 2;
        for (i, wall) in group.into_iter().enumerate() {
            let mut id = base.clone();
            if i != longest {
                while id == base || walls.contains_key(&id) || m.faces.contains_key(&id) {
                    id = format!("{base}_{n}");
                    n += 1;
                }
            }
            walls.insert(id, wall);
        }
    }

    let rooms = rooms
        .iter()
        .zip(&rings)
        .map(|((id, _), ring)| {
            let ids = ring.iter().map(|(n, _)| number[n].clone()).collect();
            ((*id).clone(), ids)
        })
        .collect();
    Graph {
        nodes,
        walls,
        rooms,
    }
}

/// An opening placed on its centreline wall: the wall, the wall node it is measured from (the end
/// nearer the opening's own corner) and its offset along the wall from that node.
#[derive(Debug, Clone, PartialEq)]
pub struct Placed {
    pub wall: String,
    pub from: String,
    pub offset: f64,
}

/// Re-expresses an opening's offset along its inner face as an offset along the centreline wall
/// that carries the face at the opening's midpoint.
pub fn place_opening(m: &Measurements, sol: &Solution, g: &Graph, o: &Opening) -> Option<Placed> {
    let f = &m.faces[&o.face];
    let other = if f.from == o.from { &f.to } else { &f.from };
    let (a, b) = (sol.corner(&o.from)?, sol.corner(other)?);
    let u = unit(sub(b, a));
    let (s0, w) = (o.offset.value?, o.width.value.unwrap_or(0.0));
    let start = add(a, mul(u, s0));
    let mid = add(a, mul(u, s0 + w / 2.0));
    let (id, wall) = g
        .walls
        .iter()
        .filter(|(_, wall)| wall.faces.contains(&o.face))
        .filter_map(|(id, wall)| {
            let (pa, pb) = (g.nodes[&wall.a], g.nodes[&wall.b]);
            let d = unit(sub(pb, pa));
            let t = dot(sub(mid, pa), d);
            let inside = t >= 0.0 && t <= dist(pa, pb);
            inside.then(|| (cross(d, sub(mid, pa)).abs(), id, wall))
        })
        .min_by(|x, y| x.0.total_cmp(&y.0))
        .map(|(_, id, wall)| (id, wall))?;
    let (pa, pb) = (g.nodes[&wall.a], g.nodes[&wall.b]);
    let (from, to) = if dot(sub(pa, a), u) <= dot(sub(pb, a), u) {
        (&wall.a, pb)
    } else {
        (&wall.b, pa)
    };
    let p = g.nodes[from];
    Some(Placed {
        wall: id.clone(),
        from: from.clone(),
        offset: dot(sub(start, p), unit(sub(to, p))),
    })
}

/// Clockwise area of a node ring, for tests and checks.
pub fn ring_area(g: &Graph, ring: &[String]) -> f64 {
    let poly: Vec<P> = ring.iter().map(|n| g.nodes[n]).collect();
    signed_area(&poly)
}
