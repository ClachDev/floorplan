//! Types for `measurements.json`, parsed strictly, and the rules `measurements.schema.json`
//! cannot express.

use std::collections::{HashMap, HashSet};

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::Error;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Measurements {
    pub name: String,
    /// The node held at the plan origin.
    pub origin: String,
    pub settings: Settings,
    pub sources: IndexMap<String, Source>,
    #[serde(default)]
    pub parameters: IndexMap<String, Parameter>,
    pub floors: IndexMap<String, Floor>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub constraints: Vec<Constraint>,
    /// Constraints stored but not applied.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub candidates: Vec<Constraint>,
    #[serde(default)]
    pub dimensions: IndexMap<String, Dimension>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    /// The sigma, in metres, within which a value counts as known.
    pub complete_sigma: f64,
    /// The sigma, in metres, of a constraint that states none.
    pub constraint_sigma: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceKind {
    Tape,
    Site,
    Assumed,
    Sketch,
    PlanImage,
    OccupancyMap,
}

impl SourceKind {
    pub fn is_image(self) -> bool {
        matches!(self, SourceKind::PlanImage | SourceKind::OccupancyMap)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            SourceKind::Tape => "tape",
            SourceKind::Site => "site",
            SourceKind::Assumed => "assumed",
            SourceKind::Sketch => "sketch",
            SourceKind::PlanImage => "plan_image",
            SourceKind::OccupancyMap => "occupancy_map",
        }
    }

    pub const ALL: [SourceKind; 6] = [
        SourceKind::Tape,
        SourceKind::Site,
        SourceKind::Assumed,
        SourceKind::Sketch,
        SourceKind::PlanImage,
        SourceKind::OccupancyMap,
    ];
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Source {
    pub kind: SourceKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub date: Option<String>,
    /// The sigma of a reading from this source that states none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sigma: Option<f64>,
    /// An image source's file in `references/`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transform: Option<Transform>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub picks: Vec<Pick>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub segments: Vec<Segment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// Pixel `[column, row]`, rows counted from the top, to plan:
/// `offset + scale · R(rotation_deg) · (column, −row)`.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Transform {
    pub rotation_deg: f64,
    pub scale: f64,
    pub offset: [f64; 2],
}

impl Transform {
    pub fn apply(&self, px: [f64; 2]) -> [f64; 2] {
        let (s, c) = self.rotation_deg.to_radians().sin_cos();
        let (u, v) = (px[0], -px[1]);
        [
            self.offset[0] + self.scale * (c * u - s * v),
            self.offset[1] + self.scale * (s * u + c * v),
        ]
    }
}

/// A corner, or a node when `room` is absent, at a pixel.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Pick {
    pub at: PickAt,
    pub px: [f64; 2],
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PickAt {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub room: Option<String>,
    pub node: String,
}

/// A stretch of a wall face between two pixels.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Segment {
    pub face: FaceRef,
    pub a: [f64; 2],
    pub b: [f64; 2],
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Unit {
    #[default]
    M,
    Deg,
}

/// A value the solver estimates. With `value` it is a reading; `initial` starts a parameter that
/// has none.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Parameter {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sigma: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub initial: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unit: Option<Unit>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

impl Parameter {
    pub fn unit(&self) -> Unit {
        self.unit.unwrap_or_default()
    }

    /// Factor from the parameter's unit to the solver's (metres, radians).
    pub fn scale(&self) -> f64 {
        match self.unit() {
            Unit::M => 1.0,
            Unit::Deg => std::f64::consts::PI / 180.0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Floor {
    pub name: String,
    /// The Home Assistant floor id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub floor_id: Option<String>,
    pub elevation: f64,
    /// The parameter holding the floor-to-ceiling height.
    pub height: String,
    pub nodes: IndexMap<String, Node>,
    pub walls: IndexMap<String, Wall>,
    pub rooms: IndexMap<String, Room>,
    #[serde(default)]
    pub openings: IndexMap<String, Opening>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Node {
    /// The sketch position.
    pub at: [f64; 2],
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WallKind {
    /// A boundary with no wall and no thickness.
    Virtual,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Beyond {
    Outside,
    Ground,
    Neighbour,
    Unheated,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Wall {
    pub nodes: [String; 2],
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thickness: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<WallKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub beyond: Option<Beyond>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

impl Wall {
    pub fn is_virtual(&self) -> bool {
        self.kind == Some(WallKind::Virtual)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RoomKind {
    Indoor,
    Outdoor,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Room {
    pub name: String,
    pub kind: RoomKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub area_id: Option<String>,
    /// The nodes around the room in order, in either direction.
    pub nodes: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OpeningKind {
    Window,
    Door,
    Panel,
    Open,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Motion {
    Hinged,
    Sliding,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Opening {
    pub wall: String,
    pub kind: OpeningKind,
    /// The corner `offset` is measured from.
    pub from: Corner,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offset: Option<Field>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<Field>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<Field>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sill: Option<Field>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub leaves: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub motion: Option<Motion>,
    /// The room a door swings into.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub into: Option<String>,
    /// The node at a door's hinge end.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hinge: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

pub const OPENING_FIELDS: [&str; 4] = ["offset", "width", "height", "sill"];

impl Opening {
    pub fn field(&self, name: &str) -> Option<&Field> {
        match name {
            "offset" => self.offset.as_ref(),
            "width" => self.width.as_ref(),
            "height" => self.height.as_ref(),
            "sill" => self.sill.as_ref(),
            _ => None,
        }
    }

    /// The fields that describe this kind of opening: a sill belongs to a window or a panel, or
    /// to any opening that records one.
    pub fn applies(&self, name: &str) -> bool {
        name != "sill"
            || matches!(self.kind, OpeningKind::Window | OpeningKind::Panel)
            || self.sill.is_some()
    }
}

/// An opening's value: a reading, or `{"parameter": id}`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Field {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sigma: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parameter: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// A room's corner at a node.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Corner {
    pub room: String,
    pub node: String,
}

/// A wall's face on the side of a room.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FaceRef {
    pub room: String,
    pub wall: String,
}

impl std::fmt::Display for Corner {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}@{}", self.room, self.node)
    }
}

impl std::fmt::Display for FaceRef {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}", self.room, self.wall)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Constraint {
    Horizontal {
        wall: String,
        source: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sigma: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        note: Option<String>,
    },
    Vertical {
        wall: String,
        source: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sigma: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        note: Option<String>,
    },
    /// The wall runs at the angle parameter plus `plus_deg`, anticlockwise from plan x.
    Angle {
        wall: String,
        parameter: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        plus_deg: Option<f64>,
        source: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sigma: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        note: Option<String>,
    },
    /// The second wall's nodes lie on the first wall's centreline.
    Collinear {
        walls: [String; 2],
        source: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sigma: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        note: Option<String>,
    },
    /// The second face lies in the first face's plane.
    Flush {
        faces: [FaceRef; 2],
        source: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sigma: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        note: Option<String>,
    },
}

impl Constraint {
    pub fn kind(&self) -> &'static str {
        match self {
            Constraint::Horizontal { .. } => "horizontal",
            Constraint::Vertical { .. } => "vertical",
            Constraint::Angle { .. } => "angle",
            Constraint::Collinear { .. } => "collinear",
            Constraint::Flush { .. } => "flush",
        }
    }

    pub fn source(&self) -> &str {
        match self {
            Constraint::Horizontal { source, .. }
            | Constraint::Vertical { source, .. }
            | Constraint::Angle { source, .. }
            | Constraint::Collinear { source, .. }
            | Constraint::Flush { source, .. } => source,
        }
    }

    pub fn sigma(&self) -> Option<f64> {
        match self {
            Constraint::Horizontal { sigma, .. }
            | Constraint::Vertical { sigma, .. }
            | Constraint::Angle { sigma, .. }
            | Constraint::Collinear { sigma, .. }
            | Constraint::Flush { sigma, .. } => *sigma,
        }
    }

    pub fn note(&self) -> Option<&str> {
        match self {
            Constraint::Horizontal { note, .. }
            | Constraint::Vertical { note, .. }
            | Constraint::Angle { note, .. }
            | Constraint::Collinear { note, .. }
            | Constraint::Flush { note, .. } => note.as_deref(),
        }
    }

    /// The walls or faces it names, as text.
    pub fn subjects(&self) -> Vec<String> {
        match self {
            Constraint::Horizontal { wall, .. }
            | Constraint::Vertical { wall, .. }
            | Constraint::Angle { wall, .. } => vec![wall.clone()],
            Constraint::Collinear { walls, .. } => walls.to_vec(),
            Constraint::Flush { faces, .. } => faces.iter().map(|f| f.to_string()).collect(),
        }
    }

    /// Whether it sets a wall's direction: `horizontal`, `vertical` or `angle`.
    fn direction_of(&self) -> Option<&str> {
        match self {
            Constraint::Horizontal { wall, .. }
            | Constraint::Vertical { wall, .. }
            | Constraint::Angle { wall, .. } => Some(wall),
            _ => None,
        }
    }

    /// The unordered pair it relates, for the rule that a pair carries each kind once.
    fn pair(&self) -> Option<(String, String)> {
        let (a, b) = match self {
            Constraint::Collinear { walls, .. } => (walls[0].clone(), walls[1].clone()),
            Constraint::Flush { faces, .. } => (faces[0].to_string(), faces[1].to_string()),
            _ => return None,
        };
        Some(if a <= b { (a, b) } else { (b, a) })
    }
}

/// A taped distance between two corners.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Dimension {
    pub from: Corner,
    pub to: Corner,
    pub value: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sigma: Option<f64>,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// An id: lower-case letters, digits and underscores, starting with a letter.
/// Per wall, the rooms it borders and the side each lies on.
pub type RoomSides<'f> = IndexMap<&'f str, Vec<(&'f str, f64)>>;

pub fn valid_id(s: &str) -> bool {
    let mut c = s.chars();
    c.next().is_some_and(|f| f.is_ascii_lowercase())
        && c.all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_')
}

/// Path of the first `null` in a JSON document.
fn find_null(v: &Value, path: &str) -> Option<String> {
    match v {
        Value::Null => Some(path.to_string()),
        Value::Object(m) => m
            .iter()
            .find_map(|(k, v)| find_null(v, &format!("{path}/{k}"))),
        Value::Array(a) => a
            .iter()
            .enumerate()
            .find_map(|(i, v)| find_null(v, &format!("{path}/{i}"))),
        _ => None,
    }
}

fn invalid<T>(s: String) -> Result<T, Error> {
    Err(Error::Model(s))
}

/// Twice the signed area of a polygon: positive when it runs anticlockwise.
pub fn signed_area2(poly: &[[f64; 2]]) -> f64 {
    (0..poly.len())
        .map(|i| {
            let (p, q) = (poly[i], poly[(i + 1) % poly.len()]);
            p[0] * q[1] - p[1] * q[0]
        })
        .sum()
}

impl Measurements {
    /// Parses and validates a measurements file. A key the format does not define, or a `null`,
    /// is an error.
    pub fn from_json(s: &str) -> Result<Self, Error> {
        let raw: Value = serde_json::from_str(s)?;
        if let Some(path) = find_null(&raw, "") {
            return invalid(format!("{path}: null is not a value; leave the key out"));
        }
        let m: Measurements = serde_json::from_str(s)?;
        m.validate()?;
        Ok(m)
    }

    /// The only floor.
    pub fn floor(&self) -> (&String, &Floor) {
        self.floors.first().expect("validated: one floor")
    }

    pub fn source_kind(&self, id: &str) -> Option<SourceKind> {
        self.sources.get(id).map(|s| s.kind)
    }

    /// A reading's sigma: its own, or its source's.
    pub fn reading_sigma(&self, sigma: Option<f64>, source: &str) -> Option<f64> {
        sigma.or_else(|| self.sources.get(source).and_then(|s| s.sigma))
    }

    /// Every rule the schema cannot express: references resolve, rooms close over walls, a wall
    /// has one direction constraint, a pair carries each kind once, ids are unique per kind, one
    /// floor.
    pub fn validate(&self) -> Result<(), Error> {
        self.validate_ids()?;
        if self.floors.len() != 1 {
            return invalid(format!(
                "{} floors: the solver handles exactly one",
                self.floors.len()
            ));
        }
        if self.settings.complete_sigma <= 0.0 || self.settings.constraint_sigma <= 0.0 {
            return invalid("settings: sigmas must be positive".into());
        }
        self.validate_sources()?;
        self.validate_parameters()?;
        let (fid, floor) = self.floor();
        self.validate_floor(fid, floor)?;
        let sides = self.room_sides(floor)?;
        self.validate_beyond(floor, &sides)?;
        self.validate_openings(floor)?;
        for (list, cs) in [
            ("constraints", &self.constraints),
            ("candidates", &self.candidates),
        ] {
            self.validate_constraints(list, cs, floor)?;
        }
        self.validate_dimensions(floor)?;
        self.validate_image_sources(floor)?;
        self.validate_used_parameters(floor)
    }

    fn validate_ids(&self) -> Result<(), Error> {
        let mut seen: HashMap<&str, HashSet<&str>> = HashMap::new();
        let mut ids: Vec<(&str, &str)> = Vec::new();
        ids.extend(self.sources.keys().map(|k| ("source", k.as_str())));
        ids.extend(self.parameters.keys().map(|k| ("parameter", k.as_str())));
        ids.extend(self.floors.keys().map(|k| ("floor", k.as_str())));
        ids.extend(self.dimensions.keys().map(|k| ("dimension", k.as_str())));
        for f in self.floors.values() {
            ids.extend(f.nodes.keys().map(|k| ("node", k.as_str())));
            ids.extend(f.walls.keys().map(|k| ("wall", k.as_str())));
            ids.extend(f.rooms.keys().map(|k| ("room", k.as_str())));
            ids.extend(f.openings.keys().map(|k| ("opening", k.as_str())));
        }
        for (kind, id) in ids {
            if !valid_id(id) {
                return invalid(format!("{kind} id {id:?} must match ^[a-z][a-z0-9_]*$"));
            }
            if !seen.entry(kind).or_default().insert(id) {
                return invalid(format!("{kind} id {id} is used twice"));
            }
        }
        Ok(())
    }

    fn need_source(&self, id: &str, ctx: &str) -> Result<SourceKind, Error> {
        match self.sources.get(id) {
            Some(s) => Ok(s.kind),
            None => invalid(format!("{ctx}: unknown source {id}")),
        }
    }

    fn need_param(&self, id: &str, unit: Unit, ctx: &str) -> Result<(), Error> {
        match self.parameters.get(id) {
            None => invalid(format!("{ctx}: unknown parameter {id}")),
            Some(p) if p.unit() != unit => {
                invalid(format!("{ctx}: parameter {id} needs unit {unit:?}"))
            }
            Some(_) => Ok(()),
        }
    }

    fn need_sigma(&self, sigma: Option<f64>, source: &str, ctx: &str) -> Result<(), Error> {
        match self.reading_sigma(sigma, source) {
            Some(s) if s > 0.0 => Ok(()),
            Some(_) => invalid(format!("{ctx}: sigma must be positive")),
            None => invalid(format!(
                "{ctx}: no sigma on the reading or on its source {source}"
            )),
        }
    }

    fn validate_sources(&self) -> Result<(), Error> {
        for (id, s) in &self.sources {
            let ctx = format!("source {id}");
            if s.sigma.is_some_and(|v| v <= 0.0) {
                return invalid(format!("{ctx}: sigma must be positive"));
            }
            if s.kind.is_image() {
                if s.image.is_none() || s.transform.is_none() || s.sigma.is_none() {
                    return invalid(format!(
                        "{ctx}: an image source needs image, transform and sigma"
                    ));
                }
                if s.transform.is_some_and(|t| t.scale <= 0.0) {
                    return invalid(format!("{ctx}: transform scale must be positive"));
                }
            } else if s.image.is_some()
                || s.transform.is_some()
                || !s.picks.is_empty()
                || !s.segments.is_empty()
            {
                return invalid(format!(
                    "{ctx}: only plan_image and occupancy_map sources take image, transform, picks and segments"
                ));
            }
        }
        Ok(())
    }

    fn validate_parameters(&self) -> Result<(), Error> {
        for (id, p) in &self.parameters {
            let ctx = format!("parameter {id}");
            match (&p.value, &p.source) {
                (Some(_), Some(src)) => {
                    self.need_source(src, &ctx)?;
                    self.need_sigma(p.sigma, src, &ctx)?;
                }
                (None, None) if p.sigma.is_none() => {}
                _ => {
                    return invalid(format!(
                        "{ctx}: a reading needs value and source together; sigma only with them"
                    ))
                }
            }
        }
        Ok(())
    }

    fn validate_floor(&self, fid: &str, floor: &Floor) -> Result<(), Error> {
        let ctx = format!("floor {fid}");
        self.need_param(&floor.height, Unit::M, &ctx)?;
        match floor.nodes.get(&self.origin) {
            None => return invalid(format!("origin: unknown node {}", self.origin)),
            Some(n) if n.at != [0.0, 0.0] => {
                return invalid(format!(
                    "origin: node {} is held at [0, 0]; its at is {:?}",
                    self.origin, n.at
                ))
            }
            Some(_) => {}
        }
        if let Some((id, _)) = floor
            .nodes
            .iter()
            .find(|(_, n)| !n.at.iter().all(|v| v.is_finite()))
        {
            return invalid(format!("node {id}: at must be finite"));
        }
        let mut pairs: HashMap<(&str, &str), &str> = HashMap::new();
        for (id, w) in &floor.walls {
            let ctx = format!("wall {id}");
            for n in &w.nodes {
                if !floor.nodes.contains_key(n) {
                    return invalid(format!("{ctx}: unknown node {n}"));
                }
            }
            if w.nodes[0] == w.nodes[1] {
                return invalid(format!("{ctx}: joins node {} to itself", w.nodes[0]));
            }
            match (&w.thickness, w.is_virtual()) {
                (Some(_), true) => {
                    return invalid(format!("{ctx}: a virtual wall has no thickness"))
                }
                (None, false) => return invalid(format!("{ctx}: needs a thickness")),
                (Some(t), false) => self.need_param(t, Unit::M, &ctx)?,
                (None, true) => {}
            }
            let key = if w.nodes[0] < w.nodes[1] {
                (w.nodes[0].as_str(), w.nodes[1].as_str())
            } else {
                (w.nodes[1].as_str(), w.nodes[0].as_str())
            };
            if let Some(other) = pairs.insert(key, id) {
                return invalid(format!(
                    "walls {other} and {id} both join {} and {}",
                    key.0, key.1
                ));
            }
        }
        for (id, r) in &floor.rooms {
            let ctx = format!("room {id}");
            if r.nodes.len() < 3 {
                return invalid(format!("{ctx}: fewer than 3 nodes"));
            }
            let mut seen = HashSet::new();
            for n in &r.nodes {
                if !floor.nodes.contains_key(n) {
                    return invalid(format!("{ctx}: unknown node {n}"));
                }
                if !seen.insert(n) {
                    return invalid(format!("{ctx}: node {n} appears twice"));
                }
            }
            for k in 0..r.nodes.len() {
                let (a, b) = (&r.nodes[k], &r.nodes[(k + 1) % r.nodes.len()]);
                if wall_between(floor, a, b).is_none() {
                    return invalid(format!("{ctx}: no wall joins {a} and {b}"));
                }
            }
            let poly: Vec<[f64; 2]> = r.nodes.iter().map(|n| floor.nodes[n].at).collect();
            if signed_area2(&poly) == 0.0 {
                return invalid(format!(
                    "{ctx}: its sketch has no area, so it has no inside"
                ));
            }
        }
        Ok(())
    }

    /// For every wall, the rooms it borders and the side each lies on: `+1` left of the wall
    /// walked from its first node, `-1` right. A room's side follows from the direction its node
    /// loop runs in the sketch.
    pub fn room_sides<'f>(&self, floor: &'f Floor) -> Result<RoomSides<'f>, Error> {
        let mut sides: IndexMap<&str, Vec<(&str, f64)>> =
            floor.walls.keys().map(|w| (w.as_str(), vec![])).collect();
        for (rid, r) in &floor.rooms {
            let poly: Vec<[f64; 2]> = r.nodes.iter().map(|n| floor.nodes[n].at).collect();
            let turn = signed_area2(&poly).signum();
            for k in 0..r.nodes.len() {
                let (a, b) = (&r.nodes[k], &r.nodes[(k + 1) % r.nodes.len()]);
                let w = wall_between(floor, a, b).expect("validated");
                let along = if floor.walls[w].nodes[0] == *a {
                    1.0
                } else {
                    -1.0
                };
                let side = turn * along;
                let list = sides.get_mut(w.as_str()).unwrap();
                if let Some((other, _)) = list.iter().find(|(_, s)| *s == side) {
                    return invalid(format!(
                        "rooms {other} and {rid} lie on the same side of wall {w}"
                    ));
                }
                list.push((rid.as_str(), side));
            }
        }
        Ok(sides)
    }

    fn validate_beyond(
        &self,
        floor: &Floor,
        sides: &IndexMap<&str, Vec<(&str, f64)>>,
    ) -> Result<(), Error> {
        for (id, w) in &floor.walls {
            if w.beyond.is_some() && sides[id.as_str()].len() == 2 {
                return invalid(format!(
                    "wall {id}: rooms border both its sides, so nothing lies beyond it"
                ));
            }
        }
        Ok(())
    }

    fn need_corner(&self, floor: &Floor, c: &Corner, ctx: &str) -> Result<(), Error> {
        match floor.rooms.get(&c.room) {
            None => invalid(format!("{ctx}: unknown room {}", c.room)),
            Some(r) if !r.nodes.contains(&c.node) => {
                invalid(format!("{ctx}: node {} is not in room {}", c.node, c.room))
            }
            Some(_) => Ok(()),
        }
    }

    fn need_face(&self, floor: &Floor, f: &FaceRef, ctx: &str) -> Result<(), Error> {
        let Some(r) = floor.rooms.get(&f.room) else {
            return invalid(format!("{ctx}: unknown room {}", f.room));
        };
        let Some(w) = floor.walls.get(&f.wall) else {
            return invalid(format!("{ctx}: unknown wall {}", f.wall));
        };
        if !borders(r, w) {
            return invalid(format!(
                "{ctx}: wall {} does not border room {}",
                f.wall, f.room
            ));
        }
        Ok(())
    }

    fn need_wall<'f>(&self, floor: &'f Floor, w: &str, ctx: &str) -> Result<&'f Wall, Error> {
        floor
            .walls
            .get(w)
            .ok_or_else(|| Error::Model(format!("{ctx}: unknown wall {w}")))
    }

    fn validate_field(&self, f: &Field, ctx: &str) -> Result<(), Error> {
        match (&f.parameter, &f.value, &f.source) {
            (Some(p), None, None) if f.sigma.is_none() => match self.parameters.get(p) {
                None => invalid(format!("{ctx}: unknown parameter {p}")),
                Some(_) => self.need_param(p, Unit::M, ctx),
            },
            (None, Some(_), Some(src)) => {
                self.need_source(src, ctx)?;
                self.need_sigma(f.sigma, src, ctx)
            }
            _ => invalid(format!(
                "{ctx}: give a reading (value and source) or a parameter"
            )),
        }
    }

    fn validate_openings(&self, floor: &Floor) -> Result<(), Error> {
        for (id, o) in &floor.openings {
            let ctx = format!("opening {id}");
            let w = self.need_wall(floor, &o.wall, &ctx)?;
            let face = FaceRef {
                room: o.from.room.clone(),
                wall: o.wall.clone(),
            };
            self.need_face(floor, &face, &ctx)?;
            if !w.nodes.contains(&o.from.node) {
                return invalid(format!(
                    "{ctx}: from node {} is not an end of wall {}",
                    o.from.node, o.wall
                ));
            }
            for name in OPENING_FIELDS {
                if let Some(f) = o.field(name) {
                    self.validate_field(f, &format!("{ctx}.{name}"))?;
                }
            }
            let door = o.kind == OpeningKind::Door;
            if !door
                && (o.leaves.is_some()
                    || o.motion.is_some()
                    || o.into.is_some()
                    || o.hinge.is_some())
            {
                return invalid(format!(
                    "{ctx}: leaves, motion, into and hinge belong to a door"
                ));
            }
            if let Some(r) = &o.into {
                let face = FaceRef {
                    room: r.clone(),
                    wall: o.wall.clone(),
                };
                self.need_face(floor, &face, &format!("{ctx}.into"))?;
            }
            if let Some(h) = &o.hinge {
                if !w.nodes.contains(h) {
                    return invalid(format!(
                        "{ctx}: hinge node {h} is not an end of wall {}",
                        o.wall
                    ));
                }
            }
        }
        Ok(())
    }

    fn validate_constraints(
        &self,
        list: &str,
        cs: &[Constraint],
        floor: &Floor,
    ) -> Result<(), Error> {
        let mut directed: HashMap<&str, usize> = HashMap::new();
        let mut pairs: HashSet<(&str, String, String)> = HashSet::new();
        for (i, c) in cs.iter().enumerate() {
            let ctx = format!("{list}[{i}] ({})", c.kind());
            self.need_source(c.source(), &ctx)?;
            if c.sigma().is_some_and(|s| s <= 0.0) {
                return invalid(format!("{ctx}: sigma must be positive"));
            }
            match c {
                Constraint::Horizontal { wall, .. } | Constraint::Vertical { wall, .. } => {
                    self.need_wall(floor, wall, &ctx)?;
                }
                Constraint::Angle {
                    wall, parameter, ..
                } => {
                    self.need_wall(floor, wall, &ctx)?;
                    self.need_param(parameter, Unit::Deg, &ctx)?;
                }
                Constraint::Collinear { walls, .. } => {
                    let a = self.need_wall(floor, &walls[0], &ctx)?;
                    let b = self.need_wall(floor, &walls[1], &ctx)?;
                    if walls[0] == walls[1] {
                        return invalid(format!("{ctx}: names wall {} twice", walls[0]));
                    }
                    let shared = a.nodes.iter().find(|n| b.nodes.contains(n));
                    let turned_by_room = |n: &String| {
                        floor
                            .rooms
                            .values()
                            .any(|r| borders(r, a) && borders(r, b) && r.nodes.contains(n))
                    };
                    if a.thickness != b.thickness && shared.is_some_and(turned_by_room) {
                        return invalid(format!(
                            "{ctx}: walls {} and {} differ in thickness and meet at a corner of \
                             one room; give each its own node and hold their faces with flush",
                            walls[0], walls[1]
                        ));
                    }
                }
                Constraint::Flush { faces, .. } => {
                    self.need_face(floor, &faces[0], &ctx)?;
                    self.need_face(floor, &faces[1], &ctx)?;
                    if faces[0] == faces[1] {
                        return invalid(format!("{ctx}: names face {} twice", faces[0]));
                    }
                }
            }
            if let Some(w) = c.direction_of() {
                if let Some(j) = directed.insert(w, i) {
                    return invalid(format!(
                        "{ctx}: wall {w} already has a direction from {list}[{j}] ({})",
                        cs[j].kind()
                    ));
                }
            }
            if let Some((a, b)) = c.pair() {
                if !pairs.insert((c.kind(), a.clone(), b.clone())) {
                    return invalid(format!("{ctx}: {a} and {b} already carry {}", c.kind()));
                }
            }
        }
        Ok(())
    }

    fn validate_dimensions(&self, floor: &Floor) -> Result<(), Error> {
        for (id, d) in &self.dimensions {
            let ctx = format!("dimension {id}");
            self.need_corner(floor, &d.from, &ctx)?;
            self.need_corner(floor, &d.to, &ctx)?;
            if d.from == d.to {
                return invalid(format!("{ctx}: from and to are the same corner"));
            }
            self.need_source(&d.source, &ctx)?;
            self.need_sigma(d.sigma, &d.source, &ctx)?;
        }
        Ok(())
    }

    fn validate_image_sources(&self, floor: &Floor) -> Result<(), Error> {
        for (id, s) in &self.sources {
            for (i, p) in s.picks.iter().enumerate() {
                let ctx = format!("source {id} pick {i}");
                match &p.at.room {
                    Some(room) => {
                        let c = Corner {
                            room: room.clone(),
                            node: p.at.node.clone(),
                        };
                        self.need_corner(floor, &c, &ctx)?;
                    }
                    None if !floor.nodes.contains_key(&p.at.node) => {
                        return invalid(format!("{ctx}: unknown node {}", p.at.node));
                    }
                    None => {}
                }
            }
            for (i, seg) in s.segments.iter().enumerate() {
                self.need_face(floor, &seg.face, &format!("source {id} segment {i}"))?;
                if seg.a == seg.b {
                    return invalid(format!("source {id} segment {i}: a and b are one pixel"));
                }
            }
        }
        Ok(())
    }

    /// A parameter that sets geometry needs a value or an `initial` to start from.
    fn validate_used_parameters(&self, floor: &Floor) -> Result<(), Error> {
        let used = floor
            .walls
            .values()
            .filter_map(|w| w.thickness.as_deref())
            .chain(self.constraints.iter().filter_map(|c| match c {
                Constraint::Angle { parameter, .. } => Some(parameter.as_str()),
                _ => None,
            }));
        for p in used {
            let par = &self.parameters[p];
            if par.value.is_none() && par.initial.is_none() {
                return invalid(format!(
                    "parameter {p}: sets geometry, so it needs a value or an initial"
                ));
            }
        }
        Ok(())
    }
}

/// The wall joining two nodes.
pub fn wall_between<'f>(floor: &'f Floor, a: &str, b: &str) -> Option<&'f String> {
    floor.walls.iter().find_map(|(id, w)| {
        let n = &w.nodes;
        ((n[0] == a && n[1] == b) || (n[0] == b && n[1] == a)).then_some(id)
    })
}

/// Whether a wall joins two consecutive nodes of a room.
pub fn borders(r: &Room, w: &Wall) -> bool {
    let k = r.nodes.len();
    (0..k).any(|i| {
        let (a, b) = (&r.nodes[i], &r.nodes[(i + 1) % k]);
        (w.nodes[0] == *a && w.nodes[1] == *b) || (w.nodes[0] == *b && w.nodes[1] == *a)
    })
}
