//! Survey completeness: which values are known well enough, and which readings to take next.
//!
//! The check solves with plan-image lengths off (a plan image is scaffolding, not evidence: its
//! errors are systematic) and its relations on. It starts from the full solve, and every corner
//! keeps a weak prior at its full-solve position, so an unmeasured direction has a large, finite
//! sigma instead of a singular covariance, and rooms keep their shape where nothing holds them.
//! Every face length, parameter and opening field is then classified against
//! `settings.complete_sigma`.

use std::collections::HashMap;

use indexmap::IndexMap;
use nalgebra::{DMatrix, DVector};
use serde::Serialize;

pub use crate::fit::Strained;
use crate::fit::{fit, strain, Fit};
use crate::model::*;
use crate::problem::SolveOptions;
use crate::solve::{solve, solve_with, Solution};
use crate::Error;

/// Sigma of the corner prior in the check solve, metres. Its information (1 per m^2) is negligible
/// against the threshold's (400 per m^2 at 5 cm).
pub const CORNER_PRIOR_SIGMA: f64 = 1.0;
/// Residuals at or over this many sigma are listed as strained.
pub const STRAIN: f64 = 2.0;
/// Faces whose lines are this close (metres) and parallel within `PARALLEL_DEG` are near-collinear.
pub const COLLINEAR_OFFSET: f64 = 0.01;
pub const PARALLEL_DEG: f64 = 1.0;
const MAX_ALTERNATIVES: usize = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Class {
    /// Taped, or read off a reference, at sigma within the threshold.
    Measured,
    /// Solved from other readings to within the threshold.
    Derived,
    /// Declared, not measured; passes unless it pushes a face over the threshold.
    Assumed,
    /// No value, or sigma over the threshold.
    Missing,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ItemKind {
    FaceLength,
    Parameter,
    OpeningField,
}

#[derive(Debug, Clone, Serialize)]
pub struct Item {
    /// `face:<id>`, `parameter:<name>` or `opening:<id>.<field>`.
    pub id: String,
    pub kind: ItemKind,
    /// Face id, parameter name or opening id.
    pub target: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field: Option<String>,
    pub class: Class,
    pub passing: bool,
    pub value: Option<f64>,
    /// Posterior sigma for solved values, the reading's sigma otherwise; in `unit`.
    pub sigma: Option<f64>,
    pub unit: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// The parameter an opening field takes its value from.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub param: Option<String>,
    /// For an assumed parameter: the faces it pushes over the threshold.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub pushes: Vec<String>,
}

/// One reading to take: tape a face length, a parameter (a wall thickness at a reveal), or an
/// opening field.
#[derive(Debug, Clone, Serialize)]
pub struct Reading {
    pub kind: ItemKind,
    pub target: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field: Option<String>,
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
pub struct RelationRef {
    /// Index into `constraints`.
    pub constraint: usize,
    pub kind: &'static str,
    pub subjects: Vec<String>,
    pub basis: Basis,
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct NearCollinear {
    pub faces: [String; 2],
    /// Largest distance of either face's corners from the other face's line, metres.
    pub offset: f64,
    pub thickness: [Option<String>; 2],
    /// Index of a stored candidate constraint on the same pair.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stored: Option<usize>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Candidates {
    /// Constraints with basis `candidate`: stored, not applied.
    pub stored: Vec<RelationRef>,
    /// Faces that run on one line but name different thickness parameters.
    pub near_collinear: Vec<NearCollinear>,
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
    /// Every item passes and the full solve fits its evidence.
    pub complete: bool,
    /// Fit of the full solve, which the check starts from.
    pub fit: Fit,
    pub threshold: f64,
    pub counts: Counts,
    pub items: Vec<Item>,
    /// Ids of the items that fail.
    pub failing: Vec<String>,
    /// Suggested readings in order: greedy steps for solved items, then direct readings.
    pub readings: Vec<Step>,
    /// Applied constraints whose only source is a plan image or the sketch.
    pub unverified: Vec<RelationRef>,
    pub candidates: Candidates,
    /// Evidence pulled furthest from its reading in the check solve.
    pub strained: Vec<Strained>,
}

fn relation_ref(i: usize, c: &Constraint) -> RelationRef {
    RelationRef {
        constraint: i,
        kind: c.relation.kind(),
        subjects: c.relation.subjects(),
        basis: c.basis,
        source: c.source.clone(),
        note: c.note.clone(),
    }
}

/// A solved quantity: gradient in the unknowns and the factor that turns its sigma into metres
/// for the threshold.
struct Solved {
    item: usize,
    g: Vec<(usize, f64)>,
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

struct Candidate {
    reading: Reading,
    h: Vec<(usize, f64)>,
}

struct Scored {
    idx: usize,
    failing_after: usize,
    excess_after: f64,
    resolves: Vec<usize>,
}

pub fn check(m: &Measurements) -> Result<CheckReport, Error> {
    let full = solve(m)?;
    let mut start = m.clone();
    for c in full.corner_ids() {
        start.sketch[c] = full.corner(c).unwrap();
    }
    for (name, p) in start.parameters.iter_mut() {
        if let Some((v, Some(_))) = full.param(name) {
            p.initial = Some(v / p.scale());
        }
    }
    for (id, r) in start.references.iter_mut() {
        if let (Reference::OccupancyMap(om), Some([phi, tx, ty, s])) = (r, full.map_transform(id)) {
            let (sn, c) = phi.sin_cos();
            om.initial.rotation_deg = phi.to_degrees();
            om.initial.scale = s;
            om.initial.origin_at = [-(c * tx + sn * ty) / s, -(-sn * tx + c * ty) / s];
        }
    }
    let opt = SolveOptions {
        plan_image_lengths: false,
        sketch_sigma: Some(CORNER_PRIOR_SIGMA),
        pins: Vec::new(),
    };
    let sol = solve_with(&start, &opt)?;
    Ok(report(m, &sol, &full))
}

impl Item {
    fn new(kind: ItemKind, target: &str, field: Option<&str>, class: Class) -> Item {
        let id = match kind {
            ItemKind::FaceLength => format!("face:{target}"),
            ItemKind::Parameter => format!("parameter:{target}"),
            ItemKind::OpeningField => format!("opening:{target}.{}", field.unwrap()),
        };
        Item {
            id,
            kind,
            target: target.to_string(),
            field: field.map(str::to_string),
            class,
            passing: class != Class::Missing,
            value: None,
            sigma: None,
            unit: "m",
            source: None,
            param: None,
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

fn report(m: &Measurements, sol: &Solution, full: &Solution) -> CheckReport {
    let thr = m.settings.complete_sigma;
    let mut items: Vec<Item> = Vec::new();
    let mut solved: Vec<Solved> = Vec::new();
    face_items(m, sol, thr, &mut items, &mut solved);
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
        .filter(|(_, c)| c.basis != Basis::Candidate)
        .filter(|(_, c)| {
            matches!(
                m.evidence(&c.source),
                Some(Evidence::Source(SourceKind::Sketch) | Evidence::PlanImage)
            )
        })
        .map(|(i, c)| relation_ref(i, c))
        .collect();
    let stored: Vec<RelationRef> = m
        .constraints
        .iter()
        .enumerate()
        .filter(|(_, c)| c.basis == Basis::Candidate)
        .map(|(i, c)| relation_ref(i, c))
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
        candidates: Candidates {
            stored,
            near_collinear: near_collinear(m, full),
        },
        strained,
    }
}

/// One item per face: measured when taped within the threshold, otherwise derived or missing by
/// its solved sigma. Every face is a solved quantity.
fn face_items(
    m: &Measurements,
    sol: &Solution,
    thr: f64,
    items: &mut Vec<Item>,
    solved: &mut Vec<Solved>,
) {
    let tape = m.tape_sigma();
    let taped: Vec<(&str, f64, &str)> = m
        .dimensions
        .iter()
        .filter_map(|d| match &d.target {
            DimTarget::Length { face } => {
                Some((face.as_str(), d.sigma.unwrap_or(tape), d.source.as_str()))
            }
            _ => None,
        })
        .collect();
    for id in m.faces.keys() {
        let (len, g) = sol.face_length(id).unwrap();
        let sigma = sol.sigma(&g);
        let reading = taped.iter().find(|t| t.0 == id);
        let (class, source) = match reading {
            Some(&(_, s, src)) if s <= thr => (Class::Measured, Some(src.to_string())),
            _ if sigma <= thr => (Class::Derived, None),
            _ => (Class::Missing, None),
        };
        solved.push(Solved {
            item: items.len(),
            g,
            scale: 1.0,
        });
        items.push(Item {
            value: Some(len),
            sigma: Some(sigma),
            source,
            ..Item::new(ItemKind::FaceLength, id, None, class)
        });
    }
}

/// Longest face governed by each angle parameter: an angle's sigma in radians times this is the
/// sideways error it puts on that face.
fn angle_reach<'m>(m: &'m Measurements, sol: &Solution) -> HashMap<&'m str, f64> {
    let mut reach = HashMap::new();
    for c in m.constraints.iter().filter(|c| c.basis != Basis::Candidate) {
        if let Relation::Angle { face, param } = &c.relation {
            let name = parse_angle_param(param).map_or(param.as_str(), |p| p.0);
            let len = sol.face_length(face).map_or(0.0, |l| l.0);
            let e = reach.entry(name).or_insert(0.0);
            *e = f64::max(*e, len);
        }
    }
    reach
}

/// A parameter is measured when its prior comes from a reading within the threshold, derived
/// when its solved sigma is, and assumed when declared so. `reach` turns an angle into metres.
fn parameter_class(
    p: &Parameter,
    evidence: Option<Evidence>,
    post: Option<f64>,
    reach: f64,
    thr: f64,
) -> Class {
    let k = p.scale();
    let prior_sigma = if p.fixed { Some(0.0) } else { p.sigma };
    let read = matches!(
        evidence,
        Some(
            Evidence::Source(SourceKind::Tape | SourceKind::Site)
                | Evidence::PlanImage
                | Evidence::OccupancyMap
        )
    );
    if evidence == Some(Evidence::Source(SourceKind::Assumed)) {
        Class::Assumed
    } else if read && p.prior.is_some() && prior_sigma.is_some_and(|s| s * k * reach <= thr) {
        Class::Measured
    } else if post.is_some_and(|s| s * k * reach <= thr) {
        Class::Derived
    } else {
        Class::Missing
    }
}

/// One item per parameter. Estimated parameters not measured are solved quantities. Returns the
/// item index and column of each estimated assumed parameter.
fn parameter_items(
    m: &Measurements,
    sol: &Solution,
    thr: f64,
    items: &mut Vec<Item>,
    solved: &mut Vec<Solved>,
) -> Vec<(usize, usize)> {
    let reaches = angle_reach(m, sol);
    let mut assumed = Vec::new();
    for (name, p) in &m.parameters {
        let k = p.scale();
        let deg = p.unit() == Unit::Deg;
        let reach = match deg {
            true => reaches.get(name.as_str()).copied().unwrap_or(1.0),
            false => 1.0,
        };
        let col = match sol.param(name) {
            Some((_, Some(col))) => Some(col),
            _ => None,
        };
        let post = col.map(|col| sol.cov[(col, col)].max(0.0).sqrt() / k);
        let class = parameter_class(p, m.evidence(&p.source), post, reach, thr);
        if let Some(col) = col {
            if class == Class::Assumed {
                assumed.push((items.len(), col));
            }
            if class != Class::Measured {
                solved.push(Solved {
                    item: items.len(),
                    g: vec![(col, 1.0)],
                    scale: reach,
                });
            }
        }
        let prior_sigma = if p.fixed { Some(0.0) } else { p.sigma };
        items.push(Item {
            value: sol.param(name).map(|(v, _)| v / k),
            sigma: post.or(prior_sigma),
            unit: if deg { "deg" } else { "m" },
            source: Some(p.source.clone()),
            ..Item::new(ItemKind::Parameter, name, None, class)
        });
    }
    assumed
}

/// Marks an assumed parameter failing when it pushes a failing face over the threshold:
/// conditioning on the parameter alone brings the face under, or conditioning on all assumptions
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
        if items[s.item].kind != ItemKind::FaceLength || var <= thr2 {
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
                let face = items[s.item].target.clone();
                items[item].pushes.push(face);
            }
        }
    }
    for &(item, _) in assumed {
        if !items[item].pushes.is_empty() {
            items[item].passing = false;
        }
    }
}

/// One item per opening field. A field set from a parameter takes that parameter's class and
/// passes when it does.
fn opening_items(m: &Measurements, thr: f64, items: &mut Vec<Item>) {
    let tape = m.tape_sigma();
    let params: HashMap<String, (Class, Option<f64>, bool)> = items
        .iter()
        .filter(|i| i.kind == ItemKind::Parameter)
        .map(|i| (i.target.clone(), (i.class, i.sigma, i.passing)))
        .collect();
    for o in &m.openings {
        for (field, fv) in o.fields() {
            let it = if let Some(p) = &fv.param {
                let (class, sigma, passing) = params[p];
                Item {
                    sigma,
                    param: Some(p.clone()),
                    passing,
                    ..Item::new(ItemKind::OpeningField, &o.id, Some(field), class)
                }
            } else {
                let src = fv.source.clone().unwrap();
                let evidence = m.evidence(&src);
                let s = fv.sigma.or_else(|| match evidence {
                    Some(Evidence::Source(SourceKind::Tape | SourceKind::Site)) => Some(tape),
                    _ => m.references.get(&src).map(Reference::sigma),
                });
                let class = if fv.value.is_none()
                    || evidence == Some(Evidence::Source(SourceKind::Unknown))
                {
                    Class::Missing
                } else if evidence == Some(Evidence::Source(SourceKind::Assumed)) {
                    Class::Assumed
                } else if s.is_some_and(|s| s <= thr) {
                    Class::Measured
                } else {
                    Class::Missing
                };
                Item {
                    sigma: s,
                    source: Some(src),
                    ..Item::new(ItemKind::OpeningField, &o.id, Some(field), class)
                }
            };
            items.push(Item {
                value: fv.value,
                ..it
            });
        }
    }
}

/// Greedy readings for the solved items, by rank-1 updates of the covariance, then one direct
/// reading per remaining failing item.
fn suggest(
    m: &Measurements,
    sol: &Solution,
    items: &[Item],
    solved: &[Solved],
    thr: f64,
) -> Vec<Step> {
    let tape = m.tape_sigma();
    let cands = candidates(m, sol, items, tape);
    let mut steps = greedy_steps(sol, items, solved, cands, thr);
    steps.extend(direct_steps(items, solved, tape));
    steps
}

fn reading(kind: ItemKind, target: &str, sigma: f64) -> Reading {
    Reading {
        kind,
        target: target.to_string(),
        field: None,
        sigma,
        resolves: vec![],
    }
}

/// Readings the greedy search may pick: tape any face not already measured, or any estimated
/// length parameter not already measured.
fn candidates(m: &Measurements, sol: &Solution, items: &[Item], tape: f64) -> Vec<Candidate> {
    let mut cands: Vec<Candidate> = items
        .iter()
        .filter(|i| i.kind == ItemKind::FaceLength && i.class != Class::Measured)
        .map(|it| Candidate {
            reading: reading(ItemKind::FaceLength, &it.target, tape),
            h: sol.face_length(&it.target).unwrap().1,
        })
        .collect();
    for (name, p) in &m.parameters {
        let item = items
            .iter()
            .find(|i| i.kind == ItemKind::Parameter && i.target == *name)
            .unwrap();
        if let (Some((_, Some(col))), Unit::M, false) =
            (sol.param(name), p.unit(), item.class == Class::Measured)
        {
            cands.push(Candidate {
                reading: reading(ItemKind::Parameter, name, tape),
                h: vec![(col, 1.0)],
            });
        }
    }
    cands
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
        if sig * sig > thr * thr {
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
fn greedy_steps(
    sol: &Solution,
    items: &[Item],
    solved: &[Solved],
    mut cands: Vec<Candidate>,
    thr: f64,
) -> Vec<Step> {
    let mut cov = sol.cov.clone();
    let mut steps = Vec::new();
    for _ in 0..200 {
        let fails: Vec<&Solved> = solved.iter().filter(|s| sigma_of(&cov, s) > thr).collect();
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
    steps
}

/// One reading per failing item that is not solved: an opening field, or a parameter, which also
/// resolves the opening fields that take their value from it.
fn direct_steps(items: &[Item], solved: &[Solved], tape: f64) -> Vec<Step> {
    let direct = |reading: Reading| Step {
        reading,
        alternatives: vec![],
        failing_after: 0,
    };
    let solved_items: Vec<usize> = solved.iter().map(|s| s.item).collect();
    let solved_params: Vec<&str> = solved_items
        .iter()
        .filter(|&&i| items[i].kind == ItemKind::Parameter)
        .map(|&i| items[i].target.as_str())
        .collect();
    let mut steps = Vec::new();
    let mut by_param: IndexMap<String, Vec<String>> = IndexMap::new();
    for (_, it) in items
        .iter()
        .enumerate()
        .filter(|(i, it)| !it.passing && !solved_items.contains(i))
    {
        if let Some(p) = &it.param {
            if !solved_params.contains(&p.as_str()) {
                by_param.entry(p.clone()).or_default().push(it.id.clone());
            }
        } else if it.kind == ItemKind::Parameter {
            by_param
                .entry(it.target.clone())
                .or_default()
                .insert(0, it.id.clone());
        } else {
            steps.push(direct(Reading {
                field: it.field.clone(),
                resolves: vec![it.id.clone()],
                ..reading(it.kind, &it.target, tape)
            }));
        }
    }
    for (p, mut resolves) in by_param {
        let pid = format!("parameter:{p}");
        if !resolves.contains(&pid) {
            resolves.insert(0, pid);
        }
        steps.push(direct(Reading {
            resolves,
            ..reading(ItemKind::Parameter, &p, tape)
        }));
    }
    steps
}

/// Pairs of faces on one line (parallel, corners within `COLLINEAR_OFFSET` of the other's line)
/// that name different thickness parameters and are not already constrained collinear.
fn near_collinear(m: &Measurements, sol: &Solution) -> Vec<NearCollinear> {
    let constrained = |a: &str, b: &str| {
        m.constraints.iter().any(|c| {
            c.basis != Basis::Candidate
                && matches!(&c.relation, Relation::Collinear { faces } if (faces[0] == a && faces[1] == b) || (faces[0] == b && faces[1] == a))
        })
    };
    let stored = |a: &str, b: &str| {
        m.constraints.iter().position(|c| {
            c.basis == Basis::Candidate
                && matches!(&c.relation, Relation::Collinear { faces } if (faces[0] == a && faces[1] == b) || (faces[0] == b && faces[1] == a))
        })
    };
    let line = |f: &Face| (sol.corner(&f.from).unwrap(), sol.corner(&f.to).unwrap());
    let dist = |(a, b): ([f64; 2], [f64; 2]), q: [f64; 2]| {
        let d = [b[0] - a[0], b[1] - a[1]];
        let l = d[0].hypot(d[1]);
        ((q[0] - a[0]) * -d[1] + (q[1] - a[1]) * d[0]).abs() / l
    };
    let sin_tol = PARALLEL_DEG.to_radians().sin();
    let faces: Vec<(&String, &Face)> = m.faces.iter().collect();
    let mut out = Vec::new();
    for i in 0..faces.len() {
        for j in i + 1..faces.len() {
            let ((ia, fa), (ib, fb)) = (faces[i], faces[j]);
            if fa.thickness == fb.thickness || constrained(ia, ib) {
                continue;
            }
            let shares = [&fa.from, &fa.to]
                .iter()
                .any(|c| **c == fb.from || **c == fb.to);
            if fa.room == fb.room && shares {
                continue;
            }
            let (la, lb) = (line(fa), line(fb));
            let (da, db) = (
                [la.1[0] - la.0[0], la.1[1] - la.0[1]],
                [lb.1[0] - lb.0[0], lb.1[1] - lb.0[1]],
            );
            let cross =
                (da[0] * db[1] - da[1] * db[0]).abs() / (da[0].hypot(da[1]) * db[0].hypot(db[1]));
            if cross > sin_tol {
                continue;
            }
            let offset = [
                dist(la, lb.0),
                dist(la, lb.1),
                dist(lb, la.0),
                dist(lb, la.1),
            ]
            .into_iter()
            .fold(0.0, f64::max);
            if offset < COLLINEAR_OFFSET {
                out.push(NearCollinear {
                    faces: [ia.clone(), ib.clone()],
                    offset,
                    thickness: [fa.thickness.clone(), fb.thickness.clone()],
                    stored: stored(ia, ib),
                });
            }
        }
    }
    out
}
