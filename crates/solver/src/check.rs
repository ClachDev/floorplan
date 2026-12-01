//! Survey completeness: which values are known well enough, and which readings to take next.
//!
//! The check solves with plan-image lengths off (a plan image is scaffolding, not evidence: its
//! errors are systematic) and its relations on. It starts from the full solve, and every corner
//! keeps a weak prior at its full-solve position, so an unmeasured direction has a large, finite
//! sigma instead of a singular covariance, and rooms keep their shape where nothing holds them.
//! Every face length, parameter and opening field is then classified against
//! `settings.complete_sigma`.

use nalgebra::{DMatrix, DVector};
use serde::Serialize;

use crate::model::*;
use crate::problem::{ResidualOrigin, SolveOptions};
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

#[derive(Debug, Clone, Serialize)]
pub struct Strained {
    pub origin: String,
    /// Root mean square of the origin's whitened residuals, in sigmas.
    pub sigmas: f64,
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
    pub complete: bool,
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

fn is_reference_of_kind(m: &Measurements, source: &str, plan: bool) -> bool {
    match m.references.get(source) {
        Some(Reference::PlanImage(_)) => plan,
        Some(Reference::OccupancyMap(_)) => !plan,
        None => false,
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

fn origin_label(m: &Measurements, o: &ResidualOrigin) -> String {
    match o {
        ResidualOrigin::Origin => format!("origin {}", m.settings.origin.corner),
        ResidualOrigin::Constraint(i) => {
            let c = &m.constraints[*i];
            format!(
                "constraint {i}: {} {}",
                c.relation.kind(),
                c.relation.subjects().join(" ")
            )
        }
        ResidualOrigin::Dimension(i) => match &m.dimensions[*i].target {
            DimTarget::Length { face } => format!("dimension {i}: length {face}"),
            DimTarget::Distance { from, to } => format!("dimension {i}: distance {from} -> {to}"),
        },
        ResidualOrigin::PlanLength { reference, face } => format!("{reference}: length {face}"),
        ResidualOrigin::Segment { reference, index } => {
            let face = match &m.references[reference] {
                Reference::OccupancyMap(om) => om.segments[*index].face.as_str(),
                _ => "",
            };
            format!("{reference}: segment {index} on {face}")
        }
        ResidualOrigin::Prior(p) => format!("parameter {p}: prior"),
        ResidualOrigin::Sketch(c) => format!("sketch {c}"),
    }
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
    };
    let sol = solve_with(&start, &opt)?;
    Ok(report(m, &sol, &full))
}

fn report(m: &Measurements, sol: &Solution, full: &Solution) -> CheckReport {
    let thr = m.settings.complete_sigma;
    let tape = m.tape_sigma();
    let mut items: Vec<Item> = Vec::new();
    let mut solved: Vec<Solved> = Vec::new();

    let taped: Vec<(&str, f64)> = m
        .dimensions
        .iter()
        .filter_map(|d| match &d.target {
            DimTarget::Length { face } => Some((face.as_str(), d.sigma.unwrap_or(tape))),
            _ => None,
        })
        .collect();

    for id in m.faces.keys() {
        let (len, g) = sol.face_length(id).unwrap();
        let sigma = sol.sigma(&g);
        let tape_sigma = taped.iter().find(|(f, _)| f == id).map(|t| t.1);
        let (class, source) = match tape_sigma {
            Some(s) if s <= thr => (Class::Measured, Some("tape".to_string())),
            _ if sigma <= thr => (Class::Derived, None),
            _ => (Class::Missing, None),
        };
        solved.push(Solved {
            item: items.len(),
            g: g.clone(),
            scale: 1.0,
        });
        items.push(Item {
            id: format!("face:{id}"),
            kind: ItemKind::FaceLength,
            target: id.clone(),
            field: None,
            class,
            passing: class != Class::Missing,
            value: Some(len),
            sigma: Some(sigma),
            unit: "m",
            source,
            param: None,
            pushes: vec![],
        });
    }

    // Longest face governed by each angle parameter: an angle's sigma in radians times this is the
    // sideways error it puts on that face.
    let mut angle_reach: std::collections::HashMap<&str, f64> = Default::default();
    for c in m.constraints.iter().filter(|c| c.basis != Basis::Candidate) {
        if let Relation::Angle { face, param } = &c.relation {
            let name = parse_angle_param(param).map_or(param.as_str(), |p| p.0);
            let len = sol.face_length(face).map_or(0.0, |l| l.0);
            let e = angle_reach.entry(name).or_insert(0.0);
            *e = e.max(len);
        }
    }

    let mut assumed_vars: Vec<(usize, usize)> = Vec::new();
    for (name, p) in &m.parameters {
        let k = p.scale();
        let unit = if p.unit() == Unit::Deg { "deg" } else { "m" };
        let reach = if p.unit() == Unit::Deg {
            angle_reach.get(name.as_str()).copied().unwrap_or(1.0)
        } else {
            1.0
        };
        let var = match sol.param(name) {
            Some((v, Some(col))) => Some((v, col)),
            _ => None,
        };
        let value = sol.param(name).map(|(v, _)| v / k);
        let post = var.map(|(_, col)| sol.cov[(col, col)].max(0.0).sqrt() / k);
        let prior_sigma = if p.fixed { Some(0.0) } else { p.sigma };
        let is_ref = m.references.contains_key(&p.source);
        let class = if p.source == "assumed" {
            Class::Assumed
        } else if (p.source == "tape" || p.source == "site" || is_ref)
            && p.prior.is_some()
            && prior_sigma.is_some_and(|s| s * k * reach <= thr)
        {
            Class::Measured
        } else if post.is_some_and(|s| s * k * reach <= thr) {
            Class::Derived
        } else {
            Class::Missing
        };
        if let Some((_, col)) = var {
            if class == Class::Assumed {
                assumed_vars.push((items.len(), col));
            }
            if class != Class::Measured {
                solved.push(Solved {
                    item: items.len(),
                    g: vec![(col, 1.0)],
                    scale: reach,
                });
            }
        }
        items.push(Item {
            id: format!("parameter:{name}"),
            kind: ItemKind::Parameter,
            target: name.clone(),
            field: None,
            class,
            passing: class != Class::Missing,
            value,
            sigma: post.or(prior_sigma),
            unit,
            source: Some(p.source.clone()),
            param: None,
            pushes: vec![],
        });
    }

    // Assumed parameters that push a failing face over the threshold: conditioning on the parameter
    // alone brings the face under, or conditioning on all assumptions does and this one carries a
    // tenth or more of that reduction.
    let thr2 = thr * thr;
    let cols: Vec<usize> = assumed_vars.iter().map(|a| a.1).collect();
    let caa_inv = if cols.is_empty() {
        None
    } else {
        DMatrix::from_fn(cols.len(), cols.len(), |i, j| sol.cov[(cols[i], cols[j])]).try_inverse()
    };
    for s in &solved {
        if items[s.item].kind != ItemKind::FaceLength {
            continue;
        }
        let var = quad(&sol.cov, &s.g);
        if var <= thr2 || cols.is_empty() {
            continue;
        }
        let u = cov_times(&sol.cov, &s.g);
        let w = DVector::from_iterator(cols.len(), cols.iter().map(|&c| u[c]));
        let joint = caa_inv
            .as_ref()
            .map_or(0.0, |inv| (w.transpose() * inv * &w)[(0, 0)]);
        for (k, &(item, col)) in assumed_vars.iter().enumerate() {
            let own = w[k] * w[k] / sol.cov[(col, col)].max(1e-300);
            if var - own <= thr2 || (var - joint <= thr2 && own >= 0.1 * joint) {
                let face = items[s.item].target.clone();
                items[item].pushes.push(face);
            }
        }
    }
    for &(item, _) in &assumed_vars {
        if !items[item].pushes.is_empty() {
            items[item].passing = false;
        }
    }

    for o in &m.openings {
        for (field, fv) in o.fields() {
            let (class, sigma, source, param) = if let Some(p) = &fv.param {
                let pi = items
                    .iter()
                    .find(|i| i.kind == ItemKind::Parameter && i.target == *p)
                    .unwrap();
                (pi.class, pi.sigma, None, Some(p.clone()))
            } else {
                let src = fv.source.clone().unwrap_or_else(|| "unknown".into());
                let s = fv.sigma.or_else(|| match src.as_str() {
                    "tape" | "site" => Some(tape),
                    other => m.references.get(other).map(Reference::sigma),
                });
                let class = if fv.value.is_none() || src == "unknown" {
                    Class::Missing
                } else if src == "assumed" {
                    Class::Assumed
                } else if s.is_some_and(|s| s <= thr) {
                    Class::Measured
                } else {
                    Class::Missing
                };
                (class, s, Some(src), None)
            };
            items.push(Item {
                id: format!("opening:{}.{field}", o.id),
                kind: ItemKind::OpeningField,
                target: o.id.clone(),
                field: Some(field.to_string()),
                class,
                passing: class != Class::Missing,
                value: fv.value,
                sigma,
                unit: "m",
                source,
                param,
                pushes: vec![],
            });
        }
    }
    let param_passing: std::collections::HashMap<String, bool> = items
        .iter()
        .filter(|i| i.kind == ItemKind::Parameter)
        .map(|i| (i.target.clone(), i.passing))
        .collect();
    for it in items.iter_mut() {
        if let Some(p) = &it.param {
            it.passing = param_passing[p];
        }
    }

    let readings = suggest(m, sol, &items, &solved, thr);

    let mut counts = Counts::default();
    for it in &items {
        match it.class {
            Class::Measured => counts.measured += 1,
            Class::Derived => counts.derived += 1,
            Class::Assumed => counts.assumed += 1,
            Class::Missing => counts.missing += 1,
        }
        counts.failing += !it.passing as usize;
    }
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
        .filter(|(_, c)| c.source == "sketch" || is_reference_of_kind(m, &c.source, true))
        .map(|(i, c)| relation_ref(i, c))
        .collect();

    let stored: Vec<RelationRef> = m
        .constraints
        .iter()
        .enumerate()
        .filter(|(_, c)| c.basis == Basis::Candidate)
        .map(|(i, c)| relation_ref(i, c))
        .collect();
    let near_collinear = near_collinear(m, full);

    let mut by_origin: indexmap::IndexMap<String, (f64, usize)> = indexmap::IndexMap::new();
    for (o, r) in sol.residual_origins() {
        if matches!(o, ResidualOrigin::Sketch(_)) {
            continue;
        }
        let e = by_origin.entry(origin_label(m, o)).or_insert((0.0, 0));
        e.0 += r * r;
        e.1 += 1;
    }
    let mut strained: Vec<Strained> = by_origin
        .into_iter()
        .map(|(origin, (ss, n))| Strained {
            origin,
            sigmas: (ss / n as f64).sqrt(),
        })
        .filter(|s| s.sigmas >= STRAIN)
        .collect();
    strained.sort_by(|a, b| b.sigmas.total_cmp(&a.sigmas));

    CheckReport {
        complete: failing.is_empty(),
        threshold: thr,
        counts,
        items,
        failing,
        readings,
        unverified,
        candidates: Candidates {
            stored,
            near_collinear,
        },
        strained,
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
    let thr2 = thr * thr;
    let mut cands: Vec<Candidate> = Vec::new();
    for it in items
        .iter()
        .filter(|i| i.kind == ItemKind::FaceLength && i.class != Class::Measured)
    {
        let (_, g) = sol.face_length(&it.target).unwrap();
        cands.push(Candidate {
            reading: Reading {
                kind: ItemKind::FaceLength,
                target: it.target.clone(),
                field: None,
                sigma: tape,
                resolves: vec![],
            },
            h: g,
        });
    }
    for (name, p) in &m.parameters {
        let item = items
            .iter()
            .find(|i| i.kind == ItemKind::Parameter && i.target == *name)
            .unwrap();
        if let (Some((_, Some(col))), Unit::M, false) =
            (sol.param(name), p.unit(), item.class == Class::Measured)
        {
            cands.push(Candidate {
                reading: Reading {
                    kind: ItemKind::Parameter,
                    target: name.clone(),
                    field: None,
                    sigma: tape,
                    resolves: vec![],
                },
                h: vec![(col, 1.0)],
            });
        }
    }

    let mut cov = sol.cov.clone();
    let mut steps = Vec::new();
    let sigma_of = |cov: &DMatrix<f64>, s: &Solved| quad(cov, &s.g).sqrt() * s.scale;
    for _ in 0..200 {
        let fails: Vec<&Solved> = solved.iter().filter(|s| sigma_of(&cov, s) > thr).collect();
        if fails.is_empty() || cands.is_empty() {
            break;
        }
        let excess_before: f64 = fails.iter().map(|s| sigma_of(&cov, s) - thr).sum();
        let mut scored: Vec<Scored> = Vec::with_capacity(cands.len());
        for (idx, c) in cands.iter().enumerate() {
            let u = cov_times(&cov, &c.h);
            let s = sparse_dot(&c.h, &u) + c.reading.sigma * c.reading.sigma;
            let mut failing_after = 0;
            let mut excess_after = 0.0;
            let mut resolves = Vec::new();
            for f in &fails {
                let gu = sparse_dot(&f.g, &u);
                let var = (quad(&cov, &f.g) - gu * gu / s).max(0.0);
                let sig = var.sqrt() * f.scale;
                if sig * sig > thr2 {
                    failing_after += 1;
                    excess_after += sig - thr;
                } else {
                    resolves.push(f.item);
                }
            }
            scored.push(Scored {
                idx,
                failing_after,
                excess_after,
                resolves,
            });
        }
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

    let solved_items: Vec<usize> = solved.iter().map(|s| s.item).collect();
    let solved_params: Vec<&str> = solved_items
        .iter()
        .filter(|&&i| items[i].kind == ItemKind::Parameter)
        .map(|&i| items[i].target.as_str())
        .collect();
    let mut by_param: indexmap::IndexMap<String, Vec<String>> = indexmap::IndexMap::new();
    for (_, it) in items
        .iter()
        .enumerate()
        .filter(|(i, it)| !it.passing && !solved_items.contains(i))
    {
        if let Some(p) = &it.param {
            if !solved_params.contains(&p.as_str()) {
                by_param.entry(p.clone()).or_default().push(it.id.clone());
            }
            continue;
        }
        if it.kind == ItemKind::Parameter {
            by_param
                .entry(it.target.clone())
                .or_default()
                .insert(0, it.id.clone());
            continue;
        }
        steps.push(Step {
            reading: Reading {
                kind: it.kind,
                target: it.target.clone(),
                field: it.field.clone(),
                sigma: tape,
                resolves: vec![it.id.clone()],
            },
            alternatives: vec![],
            failing_after: 0,
        });
    }
    for (p, resolves) in by_param {
        let mut resolves = resolves;
        let pid = format!("parameter:{p}");
        if !resolves.contains(&pid) {
            resolves.insert(0, pid);
        }
        steps.push(Step {
            reading: Reading {
                kind: ItemKind::Parameter,
                target: p,
                field: None,
                sigma: tape,
                resolves,
            },
            alternatives: vec![],
            failing_after: 0,
        });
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
