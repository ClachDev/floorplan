//! How well a solve fits its evidence.
//!
//! The cost is the sum of squared whitened residuals, so a solve that fits its evidence to the
//! stated sigmas scores about one per degree of freedom. A solve that settles in a wrong minimum,
//! or a reading with a slip in it, scores far more.

use indexmap::IndexMap;
use serde::Serialize;

use crate::model::{DimTarget, Measurements, Reference};
use crate::plan::signed_area;
use crate::problem::ResidualOrigin;
use crate::solve::Solution;

/// Cost per degree of freedom over which a solve fails its fit.
pub const COST_LIMIT: f64 = 3.0;
const WORST: usize = 5;

#[derive(Debug, Clone, Serialize)]
pub struct Strained {
    pub origin: String,
    /// Root mean square of the origin's whitened residuals, in sigmas.
    pub sigmas: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct Fit {
    pub ok: bool,
    pub cost: f64,
    pub residuals: usize,
    pub unknowns: usize,
    /// `cost / (residuals - unknowns)`; absent when there are no more residuals than unknowns.
    pub cost_per_dof: Option<f64>,
    pub limit: f64,
    /// Rooms whose solved corners run anticlockwise: folded over one of their own walls.
    pub folded: Vec<String>,
    /// The evidence furthest from its reading, worst first.
    pub worst: Vec<Strained>,
}

pub(crate) fn origin_label(m: &Measurements, o: &ResidualOrigin) -> String {
    match o {
        ResidualOrigin::Origin(f) => format!("floor {f}: origin {}", m.floors[f].origin.corner),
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
            DimTarget::Between { a, b } => format!("dimension {i}: between {a} and {b}"),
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
        ResidualOrigin::Pin(c) => format!("pin {c}"),
    }
}

/// Every piece of evidence by its root mean square residual, worst first.
pub(crate) fn strain(m: &Measurements, sol: &Solution) -> Vec<Strained> {
    let mut by_origin: IndexMap<String, (f64, usize)> = IndexMap::new();
    for (o, r) in sol.residual_origins() {
        if !is_evidence(o) {
            continue;
        }
        let e = by_origin.entry(origin_label(m, o)).or_insert((0.0, 0));
        e.0 += r * r;
        e.1 += 1;
    }
    let mut out: Vec<Strained> = by_origin
        .into_iter()
        .map(|(origin, (ss, n))| Strained {
            origin,
            sigmas: (ss / n as f64).sqrt(),
        })
        .collect();
    out.sort_by(|a, b| b.sigmas.total_cmp(&a.sigmas));
    out
}

/// Sketch priors and drag pins hold the solve in place; they are not evidence, so the fit leaves
/// them out of its cost and its residual count.
fn is_evidence(o: &ResidualOrigin) -> bool {
    !matches!(o, ResidualOrigin::Sketch(_) | ResidualOrigin::Pin(_))
}

pub fn fit(m: &Measurements, sol: &Solution) -> Fit {
    let (residuals, cost) = sol
        .residual_origins()
        .filter(|(o, _)| is_evidence(o))
        .fold((0, 0.0), |(n, c), (_, r)| (n + 1, c + r * r));
    let unknowns = sol.unknowns();
    let cost_per_dof = (residuals > unknowns).then(|| cost / (residuals - unknowns) as f64);
    let folded: Vec<String> = m
        .rooms
        .iter()
        .filter(|(_, r)| {
            let poly: Vec<[f64; 2]> = r.corners.iter().filter_map(|c| sol.corner(c)).collect();
            signed_area(&poly) <= 0.0
        })
        .map(|(id, _)| id.clone())
        .collect();
    Fit {
        ok: folded.is_empty() && cost_per_dof.is_none_or(|c| c <= COST_LIMIT),
        cost,
        residuals,
        unknowns,
        cost_per_dof,
        limit: COST_LIMIT,
        folded,
        worst: strain(m, sol).into_iter().take(WORST).collect(),
    }
}
