//! Survey completeness: which values are known well enough, and which readings to take next.
//!
//! The check solves with `plan_image` picks and segments off: a drawn plan is scaffolding, not
//! evidence, and its errors are systematic. Constraints sourced from it stay on. It starts from
//! the full solve. Every room side, parameter and opening field is then classified against
//! `settings.complete_sigma`.

use std::collections::{HashMap, HashSet};

use indexmap::IndexMap;
use nalgebra::{DMatrix, DVector};
use serde::Serialize;

pub use crate::fit::Strained;
use crate::fit::{fit, strain, Fit};
use crate::model::*;
use crate::problem::SolveOptions;
use crate::solve::{solve, solve_from, Grad, Solution};
use crate::Error;

/// Residuals at or over this many sigma are listed as strained.
pub const STRAIN: f64 = 2.0;
/// A corner whose walls turn by less than this is a point on a straight face, with nothing to
/// hold a tape against.
pub const IN_LINE_DEG: f64 = 1.0;
/// Corners closer than this, in metres, are one point to a tape.
pub const SAME_POINT: f64 = 0.01;
/// The sigma of a suggested reading when no tape source states one: a tape measure's centimetre.
pub const TAPE_SIGMA: f64 = 0.01;
const MAX_ALTERNATIVES: usize = 3;

/// Source kinds whose readings count as measured.
const READING_KINDS: [SourceKind; 3] =
    [SourceKind::Tape, SourceKind::Site, SourceKind::OccupancyMap];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Class {
    /// Read within the threshold.
    Measured,
    /// Solved from other readings to within the threshold.
    Derived,
    /// Declared, not measured; passes unless it pushes a side over the threshold.
    Assumed,
    /// No value, or sigma over the threshold.
    Missing,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ItemKind {
    Side,
    Parameter,
    OpeningField,
}

#[derive(Debug, Clone, Serialize)]
pub struct Item {
    /// `side:<room>.<wall>`, `parameter:<id>` or `opening:<id>.<field>`.
    pub id: String,
    pub kind: ItemKind,
    pub class: Class,
    pub passing: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<f64>,
    /// Posterior sigma for solved values, the reading's sigma otherwise; in `unit`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sigma: Option<f64>,
    pub unit: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// The parameter an opening field takes its value from.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parameter: Option<String>,
    /// For an assumed parameter: the sides it pushes over the threshold.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub pushes: Vec<String>,
}

/// What to read.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Want {
    /// Tape between two corners.
    Dimension {
        from: Corner,
        to: Corner,
    },
    /// Read a parameter: a wall thickness at a reveal, a height, an angle.
    Parameter {
        parameter: String,
    },
    OpeningField {
        opening: String,
        field: String,
    },
}

#[derive(Debug, Clone, Serialize)]
pub struct Reading {
    #[serde(flatten)]
    pub want: Want,
    /// Sigma the reading is assumed to have.
    pub sigma: f64,
    /// Items that pass once this reading is in.
    pub resolves: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Step {
    pub reading: Reading,
    /// Other readings at this step that also make progress, best first.
    pub alternatives: Vec<Reading>,
    /// Failing solved items left after the reading.
    pub failing_after: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct ConstraintRef {
    /// Index into its list.
    pub index: usize,
    pub kind: &'static str,
    pub subjects: Vec<String>,
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// A closed loop of walls that no room names.
#[derive(Debug, Clone, Serialize)]
pub struct Loop {
    pub nodes: Vec<String>,
    pub walls: Vec<String>,
    pub area: f64,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct Counts {
    pub measured: usize,
    pub derived: usize,
    pub assumed: usize,
    pub missing: usize,
    pub failing: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct CheckReport {
    /// Every item passes, no assumption pushes a side over the threshold, and the full solve fits
    /// its evidence.
    pub complete: bool,
    /// Fit of the full solve, which the check starts from.
    pub fit: Fit,
    pub threshold: f64,
    pub counts: Counts,
    pub items: Vec<Item>,
    /// Ids of the items that fail.
    pub failing: Vec<String>,
    /// Suggested readings in order: greedy corner-to-corner steps, then direct readings.
    pub readings: Vec<Step>,
    /// Applied constraints sourced only from a plan image or the sketch.
    pub unverified: Vec<ConstraintRef>,
    /// The stored `candidates`.
    pub candidates: Vec<ConstraintRef>,
    pub unnamed_loops: Vec<Loop>,
    /// Evidence pulled furthest from its reading in the check solve.
    pub strained: Vec<Strained>,
}

fn constraint_ref(i: usize, c: &Constraint) -> ConstraintRef {
    ConstraintRef {
        index: i,
        kind: c.kind(),
        subjects: c.subjects(),
        source: c.source().to_string(),
        note: c.note().map(str::to_string),
    }
}

/// A solved item: its gradient in the unknowns and the factor that turns its sigma into metres.
struct Solved {
    item: usize,
    g: Grad,
    scale: f64,
}

fn quad(cov: &DMatrix<f64>, g: &[(usize, f64)]) -> f64 {
    let mut v = 0.0;
    for &(i, gi) in g {
        for &(j, gj) in g {
            v += gi * gj * cov[(i, j)];
        }
    }
    v.max(0.0)
}

fn cov_times(cov: &DMatrix<f64>, h: &[(usize, f64)]) -> DVector<f64> {
    let mut u = DVector::zeros(cov.nrows());
    for &(k, hk) in h {
        u.axpy(hk, &cov.column(k), 1.0);
    }
    u
}

fn sparse_dot(g: &[(usize, f64)], u: &DVector<f64>) -> f64 {
    g.iter().map(|&(i, gi)| gi * u[i]).sum()
}

pub fn check(m: &Measurements) -> Result<CheckReport, Error> {
    let full = solve(m)?;
    let sol = solve_from(
        m,
        &SolveOptions {
            plan_image: false,
            ..SolveOptions::default()
        },
        &full,
    )?;
    Ok(report(m, &sol, &full))
}

impl Item {
    fn new(kind: ItemKind, id: String, class: Class) -> Item {
        Item {
            id,
            kind,
            class,
            passing: class != Class::Missing,
            value: None,
            sigma: None,
            unit: "m",
            source: None,
            parameter: None,
            pushes: vec![],
        }
    }
}

impl Counts {
    fn of(items: &[Item]) -> Counts {
        let mut counts = Counts::default();
        for it in items {
            match it.class {
                Class::Measured => counts.measured += 1,
                Class::Derived => counts.derived += 1,
                Class::Assumed => counts.assumed += 1,
                Class::Missing => counts.missing += 1,
            }
            counts.failing += !it.passing as usize;
        }
        counts
    }
}

fn tape_sigma(m: &Measurements) -> f64 {
    m.sources
        .values()
        .find(|s| s.kind == SourceKind::Tape && s.sigma.is_some())
        .and_then(|s| s.sigma)
        .unwrap_or(TAPE_SIGMA)
}

fn report(m: &Measurements, sol: &Solution, full: &Solution) -> CheckReport {
    let thr = m.settings.complete_sigma;
    let mut items: Vec<Item> = Vec::new();
    let mut solved: Vec<Solved> = Vec::new();
    side_items(m, sol, thr, &mut items, &mut solved);
    let assumed = parameter_items(m, sol, thr, &mut items, &mut solved);
    mark_pushes(sol, &mut items, &solved, &assumed, thr);
    opening_items(m, thr, &mut items);

    let readings = suggest(m, sol, &items, &solved, thr);
    let counts = Counts::of(&items);
    let failing: Vec<String> = items
        .iter()
        .filter(|i| !i.passing)
        .map(|i| i.id.clone())
        .collect();
    let unverified = m
        .constraints
        .iter()
        .enumerate()
        .filter(|(_, c)| {
            matches!(
                m.source_kind(c.source()),
                Some(SourceKind::Sketch | SourceKind::PlanImage)
            )
        })
        .map(|(i, c)| constraint_ref(i, c))
        .collect();
    let candidates = m
        .candidates
        .iter()
        .enumerate()
        .map(|(i, c)| constraint_ref(i, c))
        .collect();
    let strained: Vec<Strained> = strain(m, sol)
        .into_iter()
        .filter(|s| s.sigmas >= STRAIN)
        .collect();
    let fit = fit(m, full);
    CheckReport {
        complete: failing.is_empty() && fit.ok,
        fit,
        threshold: thr,
        counts,
        items,
        failing,
        readings,
        unverified,
        candidates,
        unnamed_loops: unnamed_loops(m, full),
        strained,
    }
}

/// Every room's sides in node order: the face and its two corners.
fn sides(m: &Measurements) -> Vec<(FaceRef, Corner, Corner)> {
    let (_, floor) = m.floor();
    let mut out = Vec::new();
    for (rid, r) in &floor.rooms {
        let len = r.nodes.len();
        for k in 0..len {
            let (a, b) = (&r.nodes[k], &r.nodes[(k + 1) % len]);
            let corner = |n: &String| Corner {
                room: rid.clone(),
                node: n.clone(),
            };
            let face = FaceRef {
                room: rid.clone(),
                wall: wall_between(floor, a, b).unwrap().clone(),
            };
            out.push((face, corner(a), corner(b)));
        }
    }
    out
}

/// The reading between two corners, if any: its source and sigma.
fn taped<'m>(m: &'m Measurements, a: &Corner, b: &Corner) -> Option<(&'m str, f64)> {
    m.dimensions.values().find_map(|d| {
        let same = (d.from == *a && d.to == *b) || (d.from == *b && d.to == *a);
        same.then(|| {
            (
                d.source.as_str(),
                m.reading_sigma(d.sigma, &d.source).unwrap(),
            )
        })
    })
}

fn is_reading(m: &Measurements, source: &str) -> bool {
    m.source_kind(source)
        .is_some_and(|k| READING_KINDS.contains(&k))
}

/// One item per room side: measured when taped corner to corner within the threshold, otherwise
/// derived or missing by its solved sigma.
fn side_items(
    m: &Measurements,
    sol: &Solution,
    thr: f64,
    items: &mut Vec<Item>,
    solved: &mut Vec<Solved>,
) {
    for (face, a, b) in sides(m) {
        let (e, g) = sol.side(&face).unwrap();
        let reading = taped(m, &a, &b).filter(|(src, s)| is_reading(m, src) && *s <= thr);
        let (class, source) = match reading {
            Some((src, _)) => (Class::Measured, Some(src.to_string())),
            None if e.sigma <= thr => (Class::Derived, None),
            None => (Class::Missing, None),
        };
        solved.push(Solved {
            item: items.len(),
            g,
            scale: 1.0,
        });
        items.push(Item {
            value: Some(e.value),
            sigma: Some(e.sigma),
            source,
            ..Item::new(ItemKind::Side, format!("side:{face}"), class)
        });
    }
}

/// The longest wall each angle parameter turns: an angle's sigma in radians times this is the
/// sideways error it puts on that wall.
fn angle_reach<'m>(m: &'m Measurements, sol: &Solution) -> HashMap<&'m str, f64> {
    let (_, floor) = m.floor();
    let mut reach = HashMap::new();
    for c in &m.constraints {
        if let Constraint::Angle {
            wall, parameter, ..
        } = c
        {
            let w = &floor.walls[wall];
            let (a, b) = (
                sol.node(&w.nodes[0]).unwrap().0,
                sol.node(&w.nodes[1]).unwrap().0,
            );
            let len = (b[0] - a[0]).hypot(b[1] - a[1]);
            let e = reach.entry(parameter.as_str()).or_insert(0.0);
            *e = f64::max(*e, len);
        }
    }
    reach
}

/// One item per parameter. Measured when it has a reading within the threshold, assumed when its
/// source is, derived when its solved sigma is within the threshold. Returns the item index and
/// column of each estimated assumed parameter.
fn parameter_items(
    m: &Measurements,
    sol: &Solution,
    thr: f64,
    items: &mut Vec<Item>,
    solved: &mut Vec<Solved>,
) -> Vec<(usize, usize)> {
    let reaches = angle_reach(m, sol);
    let mut assumed = Vec::new();
    for (id, p) in &m.parameters {
        let k = p.scale();
        let deg = p.unit() == Unit::Deg;
        let reach = if deg {
            reaches.get(id.as_str()).copied().unwrap_or(1.0)
        } else {
            1.0
        };
        let within = |s: f64| s * k * reach <= thr;
        let col = sol.param(m, id).and_then(|(_, c)| c);
        let post = col.map(|c| sol.cov[(c, c)].max(0.0).sqrt() / k);
        let read_sigma = p
            .source
            .as_deref()
            .and_then(|s| m.reading_sigma(p.sigma, s));
        let kind = p.source.as_deref().and_then(|s| m.source_kind(s));
        let class = if kind == Some(SourceKind::Assumed) {
            Class::Assumed
        } else if kind.is_some_and(|k| READING_KINDS.contains(&k)) && read_sigma.is_some_and(within)
        {
            Class::Measured
        } else if post.is_some_and(within) {
            Class::Derived
        } else {
            Class::Missing
        };
        if let Some(col) = col {
            if class == Class::Assumed {
                assumed.push((items.len(), col));
            }
            if class != Class::Measured {
                solved.push(Solved {
                    item: items.len(),
                    g: vec![(col, 1.0)],
                    scale: k * reach,
                });
            }
        }
        items.push(Item {
            value: sol.param(m, id).map(|(v, _)| v),
            sigma: post.or(read_sigma),
            unit: if deg { "deg" } else { "m" },
            source: p.source.clone(),
            ..Item::new(ItemKind::Parameter, format!("parameter:{id}"), class)
        });
    }
    assumed
}

/// Marks an assumed parameter failing when it pushes a failing side over the threshold:
/// conditioning on the parameter alone brings the side under, or conditioning on all assumptions
/// does and this one carries a tenth or more of that reduction.
fn mark_pushes(
    sol: &Solution,
    items: &mut [Item],
    solved: &[Solved],
    assumed: &[(usize, usize)],
    thr: f64,
) {
    if assumed.is_empty() {
        return;
    }
    let thr2 = thr * thr;
    let cols: Vec<usize> = assumed.iter().map(|a| a.1).collect();
    let caa_inv =
        DMatrix::from_fn(cols.len(), cols.len(), |i, j| sol.cov[(cols[i], cols[j])]).try_inverse();
    for s in solved {
        let var = quad(&sol.cov, &s.g);
        if items[s.item].kind != ItemKind::Side || var <= thr2 {
            continue;
        }
        let u = cov_times(&sol.cov, &s.g);
        let w = DVector::from_iterator(cols.len(), cols.iter().map(|&c| u[c]));
        let joint = caa_inv
            .as_ref()
            .map_or(0.0, |inv| (w.transpose() * inv * &w)[(0, 0)]);
        for (k, &(item, col)) in assumed.iter().enumerate() {
            let own = w[k] * w[k] / sol.cov[(col, col)].max(1e-300);
            if var - own <= thr2 || (var - joint <= thr2 && own >= 0.1 * joint) {
                let side = items[s.item].id.trim_start_matches("side:").to_string();
                items[item].pushes.push(side);
            }
        }
    }
    for &(item, _) in assumed {
        if !items[item].pushes.is_empty() {
            items[item].passing = false;
        }
    }
}

/// One item per opening field that applies to its kind. A field set from a parameter takes that
/// parameter's class and passes when it does.
fn opening_items(m: &Measurements, thr: f64, items: &mut Vec<Item>) {
    let (_, floor) = m.floor();
    let params: HashMap<String, (Class, Option<f64>, bool)> = items
        .iter()
        .filter(|i| i.kind == ItemKind::Parameter)
        .map(|i| {
            let id = i.id.trim_start_matches("parameter:").to_string();
            (id, (i.class, i.sigma, i.passing))
        })
        .collect();
    for (oid, o) in &floor.openings {
        for name in OPENING_FIELDS.into_iter().filter(|n| o.applies(n)) {
            let id = format!("opening:{oid}.{name}");
            let item = match o.field(name) {
                None => Item::new(ItemKind::OpeningField, id, Class::Missing),
                Some(Field {
                    parameter: Some(p), ..
                }) => {
                    let (class, sigma, passing) = params[p];
                    Item {
                        sigma,
                        parameter: Some(p.clone()),
                        passing,
                        ..Item::new(ItemKind::OpeningField, id, class)
                    }
                }
                Some(f) => {
                    let src = f.source.clone().unwrap();
                    let s = m.reading_sigma(f.sigma, &src);
                    let class = if m.source_kind(&src) == Some(SourceKind::Assumed) {
                        Class::Assumed
                    } else if is_reading(m, &src) && s.is_some_and(|s| s <= thr) {
                        Class::Measured
                    } else {
                        Class::Missing
                    };
                    Item {
                        value: f.value,
                        sigma: s,
                        source: Some(src),
                        ..Item::new(ItemKind::OpeningField, id, class)
                    }
                }
            };
            items.push(item);
        }
    }
}

struct Candidate {
    reading: Reading,
    h: Grad,
}

struct Scored {
    idx: usize,
    failing_after: usize,
    excess_after: f64,
    resolves: Vec<usize>,
}

/// Greedy corner-to-corner readings by rank-1 updates of the covariance, then a direct reading
/// for each failing parameter and opening field they leave.
fn suggest(
    m: &Measurements,
    sol: &Solution,
    items: &[Item],
    solved: &[Solved],
    thr: f64,
) -> Vec<Step> {
    let tape = tape_sigma(m);
    let cands = candidates(m, sol, tape);
    let (mut steps, cov) = greedy_steps(sol, items, solved, cands, thr);
    steps.extend(direct_steps(items, solved, &cov, thr, tape));
    steps
}

/// A corner on a straight face, where the room's two walls run on in line.
fn in_line(sol: &Solution, c: &Corner) -> bool {
    let (u, v) = sol.turn(c).unwrap();
    let cross = u[0] * v[1] - u[1] * v[0];
    let dot = u[0] * v[0] + u[1] * v[1];
    dot > 0.0 && cross.abs() < IN_LINE_DEG.to_radians().sin()
}

/// Every pair of corners in one room that a tape can span: both are real corners, they are
/// apart, and no reading joins them yet.
fn candidates(m: &Measurements, sol: &Solution, tape: f64) -> Vec<Candidate> {
    let (_, floor) = m.floor();
    let mut out = Vec::new();
    for (rid, r) in &floor.rooms {
        let corners: Vec<Corner> = r
            .nodes
            .iter()
            .map(|n| Corner {
                room: rid.clone(),
                node: n.clone(),
            })
            .filter(|c| !in_line(sol, c))
            .collect();
        // Sides first, then the longer spans.
        let len = corners.len();
        let mut pairs: Vec<(usize, usize)> = Vec::new();
        for gap in 1..len {
            for i in 0..len {
                let j = (i + gap) % len;
                let pair = (i.min(j), i.max(j));
                if !pairs.contains(&pair) {
                    pairs.push(pair);
                }
            }
        }
        for (i, j) in pairs {
            let (a, b) = (&corners[i], &corners[j]);
            if taped(m, a, b).is_some() {
                continue;
            }
            let (e, h) = sol.distance(a, b).unwrap();
            if e.value < SAME_POINT {
                continue;
            }
            out.push(Candidate {
                reading: Reading {
                    want: Want::Dimension {
                        from: a.clone(),
                        to: b.clone(),
                    },
                    sigma: tape,
                    resolves: vec![],
                },
                h,
            });
        }
    }
    out
}

fn sigma_of(cov: &DMatrix<f64>, s: &Solved) -> f64 {
    quad(cov, &s.g).sqrt() * s.scale
}

/// Failing items left, and their summed excess sigma, after candidate `idx` is read.
fn score(cov: &DMatrix<f64>, idx: usize, c: &Candidate, fails: &[&Solved], thr: f64) -> Scored {
    let u = cov_times(cov, &c.h);
    let s = sparse_dot(&c.h, &u) + c.reading.sigma * c.reading.sigma;
    let mut failing_after = 0;
    let mut excess_after = 0.0;
    let mut resolves = Vec::new();
    for f in fails {
        let gu = sparse_dot(&f.g, &u);
        let var = (quad(cov, &f.g) - gu * gu / s).max(0.0);
        let sig = var.sqrt() * f.scale;
        if sig > thr {
            failing_after += 1;
            excess_after += sig - thr;
        } else {
            resolves.push(f.item);
        }
    }
    Scored {
        idx,
        failing_after,
        excess_after,
        resolves,
    }
}

/// Repeatedly takes the candidate that leaves the fewest failing solved items, then the least
/// excess sigma, and conditions the covariance on it; stops when no candidate makes progress.
/// Returns the steps and the covariance after them.
fn greedy_steps(
    sol: &Solution,
    items: &[Item],
    solved: &[Solved],
    mut cands: Vec<Candidate>,
    thr: f64,
) -> (Vec<Step>, DMatrix<f64>) {
    let mut cov = sol.cov.clone();
    let mut steps = Vec::new();
    for _ in 0..200 {
        let fails: Vec<&Solved> = solved
            .iter()
            .filter(|s| items[s.item].class != Class::Assumed && sigma_of(&cov, s) > thr)
            .collect();
        if fails.is_empty() || cands.is_empty() {
            break;
        }
        let excess_before: f64 = fails.iter().map(|s| sigma_of(&cov, s) - thr).sum();
        let mut scored: Vec<Scored> = cands
            .iter()
            .enumerate()
            .map(|(idx, c)| score(&cov, idx, c, &fails, thr))
            .collect();
        scored.sort_by(|a, b| {
            a.failing_after
                .cmp(&b.failing_after)
                .then(a.excess_after.total_cmp(&b.excess_after))
                .then(a.idx.cmp(&b.idx))
        });
        let best = &scored[0];
        let progress = |s: &Scored| {
            s.failing_after < fails.len()
                || (best.failing_after == fails.len() && s.excess_after < excess_before - 1e-9)
        };
        if !progress(best) {
            break;
        }
        let with_resolves = |s: &Scored| {
            let mut r = cands[s.idx].reading.clone();
            r.resolves = s.resolves.iter().map(|&i| items[i].id.clone()).collect();
            r
        };
        let reading = with_resolves(best);
        let alternatives: Vec<Reading> = scored[1..]
            .iter()
            .filter(|s| progress(s))
            .take(MAX_ALTERNATIVES)
            .map(with_resolves)
            .collect();
        let failing_after = best.failing_after;
        let c = cands.remove(best.idx);
        let u = cov_times(&cov, &c.h);
        let s = sparse_dot(&c.h, &u) + c.reading.sigma * c.reading.sigma;
        cov -= &u * u.transpose() / s;
        steps.push(Step {
            reading,
            alternatives,
            failing_after,
        });
    }
    (steps, cov)
}

/// One reading per failing parameter or opening field that the greedy readings leave failing. A
/// parameter's reading also resolves the opening fields that take their value from it.
fn direct_steps(
    items: &[Item],
    solved: &[Solved],
    cov: &DMatrix<f64>,
    thr: f64,
    tape: f64,
) -> Vec<Step> {
    let direct = |want: Want, resolves: Vec<String>| Step {
        reading: Reading {
            want,
            sigma: tape,
            resolves,
        },
        alternatives: vec![],
        failing_after: 0,
    };
    let resolved: HashSet<&str> = solved
        .iter()
        .filter(|s| sigma_of(cov, s) <= thr)
        .map(|s| items[s.item].id.as_str())
        .collect();
    let mut steps = Vec::new();
    let mut by_param: IndexMap<String, Vec<String>> = IndexMap::new();
    for it in items {
        if it.passing || it.kind == ItemKind::Side || resolved.contains(it.id.as_str()) {
            continue;
        }
        match (&it.parameter, it.kind) {
            (Some(p), _) => {
                if !resolved.contains(format!("parameter:{p}").as_str()) {
                    by_param.entry(p.clone()).or_default().push(it.id.clone());
                }
            }
            (None, ItemKind::Parameter) => {
                let p = it.id.trim_start_matches("parameter:").to_string();
                by_param.entry(p).or_default().insert(0, it.id.clone());
            }
            _ => {
                let (opening, field) = it
                    .id
                    .trim_start_matches("opening:")
                    .split_once('.')
                    .unwrap();
                let want = Want::OpeningField {
                    opening: opening.to_string(),
                    field: field.to_string(),
                };
                steps.push(direct(want, vec![it.id.clone()]));
            }
        }
    }
    for (p, resolves) in by_param {
        steps.push(direct(Want::Parameter { parameter: p }, resolves));
    }
    steps
}

/// Closed loops of walls that bound an area and that no room names: the bounded faces of the
/// floor's wall graph, drawn at the solved node positions.
fn unnamed_loops(m: &Measurements, sol: &Solution) -> Vec<Loop> {
    let (_, floor) = m.floor();
    let at: Vec<[f64; 2]> = floor.nodes.keys().map(|n| sol.node(n).unwrap().0).collect();
    let ix = |n: &str| floor.nodes.get_index_of(n).unwrap();
    let mut out_edges: Vec<Vec<(f64, usize, usize)>> = vec![vec![]; at.len()];
    for (w, wall) in floor.walls.values().enumerate() {
        let (a, b) = (ix(&wall.nodes[0]), ix(&wall.nodes[1]));
        for (p, q) in [(a, b), (b, a)] {
            let ang = (at[q][1] - at[p][1]).atan2(at[q][0] - at[p][0]);
            out_edges[p].push((ang, w, q));
        }
    }
    for e in &mut out_edges {
        e.sort_by(|x, y| x.0.total_cmp(&y.0));
    }
    let room_sets: Vec<HashSet<usize>> = floor
        .rooms
        .values()
        .map(|r| {
            let len = r.nodes.len();
            (0..len)
                .map(|k| {
                    let w = wall_between(floor, &r.nodes[k], &r.nodes[(k + 1) % len]).unwrap();
                    floor.walls.get_index_of(w).unwrap()
                })
                .collect()
        })
        .collect();
    let mut seen: HashSet<(usize, usize)> = HashSet::new();
    let mut loops = Vec::new();
    for start in 0..at.len() {
        for &(_, w0, v0) in &out_edges[start] {
            if seen.contains(&(start, v0)) {
                continue;
            }
            let (mut u, mut v, mut w) = (start, v0, w0);
            let mut nodes = Vec::new();
            let mut walls = Vec::new();
            while seen.insert((u, v)) {
                nodes.push(u);
                walls.push(w);
                let list = &out_edges[v];
                let back = list.iter().position(|e| e.2 == u && e.1 == w).unwrap();
                let next = list[(back + list.len() - 1) % list.len()];
                (u, v, w) = (v, next.2, next.1);
            }
            let poly: Vec<[f64; 2]> = nodes.iter().map(|&n| at[n]).collect();
            let area2 = signed_area2(&poly);
            let set: HashSet<usize> = walls.iter().copied().collect();
            if area2 > 0.0 && !room_sets.contains(&set) {
                loops.push(Loop {
                    nodes: nodes
                        .iter()
                        .map(|&n| floor.nodes.get_index(n).unwrap().0.clone())
                        .collect(),
                    walls: walls
                        .iter()
                        .map(|&w| floor.walls.get_index(w).unwrap().0.clone())
                        .collect(),
                    area: area2 / 2.0,
                });
            }
        }
    }
    loops
}
