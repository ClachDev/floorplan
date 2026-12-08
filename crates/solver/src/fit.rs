//! How well a solve fits its evidence.
//!
//! The cost is the sum of squared whitened residuals, so a solve that fits its evidence to the
//! stated sigmas scores about one per degree of freedom. A solve that settles in a wrong minimum,
//! or a reading with a slip in it, scores far more.

use indexmap::IndexMap;
use serde::Serialize;

use crate::model::{signed_area2, Measurements};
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cost_per_dof: Option<f64>,
    pub limit: f64,
    /// Rooms whose solved corners run the other way from their sketch: folded over a wall.
    pub folded: Vec<String>,
    /// The evidence furthest from its reading, worst first.
    pub worst: Vec<Strained>,
}

pub(crate) fn origin_label(m: &Measurements, o: &ResidualOrigin) -> String {
    match o {
        ResidualOrigin::Sketch(n) => format!("sketch {n}"),
        ResidualOrigin::Pin(n) => format!("pin {n}"),
        ResidualOrigin::Parameter(p) => format!("parameter {p}"),
        ResidualOrigin::Constraint(i) => {
            let c = &m.constraints[*i];
            format!("constraint {i}: {} {}", c.kind(), c.subjects().join(" "))
        }
        ResidualOrigin::Dimension(d) => {
            let dim = &m.dimensions[d];
            format!("dimension {d}: {} to {}", dim.from, dim.to)
        }
        ResidualOrigin::Pick { source, index } => {
            let at = &m.sources[source].picks[*index].at;
            match &at.room {
                Some(r) => format!("{source}: pick {index} at {r}@{}", at.node),
                None => format!("{source}: pick {index} at node {}", at.node),
            }
        }
        ResidualOrigin::Segment { source, index } => {
            let face = &m.sources[source].segments[*index].face;
            format!("{source}: segment {index} on {face}")
        }
    }
}

/// Every piece of evidence by its root mean square residual, worst first. The sketch and pins
/// are left out: they hold the solve in place and are not evidence.
pub(crate) fn strain(m: &Measurements, sol: &Solution) -> Vec<Strained> {
    let mut by_origin: IndexMap<String, (f64, usize)> = IndexMap::new();
    for (o, r) in sol.residual_origins() {
        if matches!(o, ResidualOrigin::Sketch(_) | ResidualOrigin::Pin(_)) {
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

pub fn fit(m: &Measurements, sol: &Solution) -> Fit {
    let residuals = sol.residuals.len();
    let unknowns = sol.unknowns();
    let cost_per_dof = (residuals > unknowns).then(|| sol.cost / (residuals - unknowns) as f64);
    let (_, floor) = m.floor();
    let folded: Vec<String> = floor
        .rooms
        .iter()
        .filter(|(id, r)| {
            let sketch: Vec<[f64; 2]> = r.nodes.iter().map(|n| floor.nodes[n].at).collect();
            let solved = sol.inner(id).unwrap();
            signed_area2(&sketch).signum() != signed_area2(&solved).signum()
        })
        .map(|(id, _)| id.clone())
        .collect();
    Fit {
        ok: folded.is_empty() && cost_per_dof.is_none_or(|c| c <= COST_LIMIT),
        cost: sol.cost,
        residuals,
        unknowns,
        cost_per_dof,
        limit: COST_LIMIT,
        folded,
        worst: strain(m, sol).into_iter().take(WORST).collect(),
    }
}
