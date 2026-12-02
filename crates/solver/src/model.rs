//! Types for a home's `measurements.json`.

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;

fn is_false(b: &bool) -> bool {
    !*b
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Measurements {
    pub units: Units,
    pub settings: Settings,
    /// Where readings come from, apart from the references. Every `source` in the file names an
    /// entry here or a reference.
    pub sources: IndexMap<String, Source>,
    pub parameters: IndexMap<String, Parameter>,
    /// Storeys of the building. The solve handles one floor.
    pub floors: IndexMap<String, Floor>,
    pub sketch: IndexMap<String, [f64; 2]>,
    pub rooms: IndexMap<String, Room>,
    pub faces: IndexMap<String, Face>,
    #[serde(default)]
    pub constraints: Vec<Constraint>,
    #[serde(default)]
    pub dimensions: Vec<Dimension>,
    #[serde(default)]
    pub openings: Vec<Opening>,
    #[serde(default)]
    pub references: IndexMap<String, Reference>,
    #[serde(default)]
    pub unresolved: IndexMap<String, Value>,
}

/// Length unit of every coordinate and reading. Only metres.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Units {
    #[serde(rename = "m")]
    M,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceKind {
    /// Read off a tape or laser measure.
    Tape,
    /// Observed on site without a reading, such as a wall that is plainly square.
    Site,
    /// A typical value, not observed.
    Assumed,
    /// No reading yet.
    Unknown,
    /// Taken from the sketch.
    Sketch,
}

impl SourceKind {
    pub fn as_str(self) -> &'static str {
        match self {
            SourceKind::Tape => "tape",
            SourceKind::Site => "site",
            SourceKind::Assumed => "assumed",
            SourceKind::Unknown => "unknown",
            SourceKind::Sketch => "sketch",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Source {
    pub kind: SourceKind,
    /// When the readings were taken or saved, ISO 8601.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// What a `source` id names: an entry in `sources`, or a reference.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Evidence {
    Source(SourceKind),
    PlanImage,
    OccupancyMap,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Settings {
    pub complete_sigma: f64,
    #[serde(default)]
    pub sigma: DefaultSigmas,
}

/// A storey: its floor level above the building datum and its height from floor to soffit.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Floor {
    pub name: String,
    /// Metres above the building datum.
    pub elevation: f64,
    /// Parameter holding the height from floor to soffit.
    pub height: String,
    /// The corner placed at this floor's plan origin.
    pub origin: Origin,
}

/// The corner placed at the plan origin, held there at `sigma`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Origin {
    pub corner: String,
    #[serde(default = "Origin::default_sigma")]
    pub sigma: f64,
}

impl Origin {
    fn default_sigma() -> f64 {
        0.001
    }
}

/// Sigmas for `observed` constraints and for tape readings that state none.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DefaultSigmas {
    pub direction: f64,
    pub offset: f64,
    pub tape: f64,
}

impl Default for DefaultSigmas {
    fn default() -> Self {
        DefaultSigmas {
            direction: 0.002,
            offset: 0.005,
            tape: 0.01,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Unit {
    #[default]
    M,
    Deg,
}

/// A named value the solver estimates. `prior`, `sigma` and `initial` are in `unit`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Parameter {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unit: Option<Unit>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prior: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sigma: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub initial: Option<f64>,
    pub source: String,
    /// Held at `prior` instead of estimated.
    #[serde(default, skip_serializing_if = "is_false")]
    pub fixed: bool,
    /// When `prior` was read, ISO 8601.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub date: Option<String>,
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
pub struct Room {
    pub name: String,
    pub floor: String,
    pub kind: RoomKind,
    pub area_id: Option<String>,
    /// Clockwise on the plan, so that every face knows which side is inside.
    pub corners: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RoomKind {
    Indoor,
    /// An outdoor area such as a terrace or yard. Its faces are all open: each is an open edge, or lies on the
    /// outer face of a wall that belongs to an indoor room.
    Outdoor,
}

/// What lies beyond a face.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FaceKind {
    Exterior,
    Party,
    Stair,
    Interior,
    /// No wall: an open edge, such as a railing.
    Open,
}

/// An inner wall face of a room, from corner to corner. `thickness` names a parameter; `None` is
/// an open side with no wall.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Face {
    pub from: String,
    pub to: String,
    pub room: String,
    pub thickness: Option<String>,
    pub kind: FaceKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Basis {
    /// Applied at the default sigma.
    Observed,
    /// Applied at the constraint's own sigma.
    Assumed,
    /// Stored, not applied.
    Candidate,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Constraint {
    #[serde(flatten)]
    pub relation: Relation,
    pub basis: Basis,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sigma: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Relation {
    /// A face, or the line through two corners, runs along plan x.
    Horizontal {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        face: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        points: Option<[String; 2]>,
    },
    /// A face, or the line through two corners, runs along plan y.
    Vertical {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        face: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        points: Option<[String; 2]>,
    },
    /// A face runs at an angle parameter, written `name` or `name+90`.
    Angle { face: String, param: String },
    /// Both corners of the other face lie a thickness outside the first face.
    ParallelOffset {
        faces: [String; 2],
        thickness: String,
    },
    /// Both corners of the other face lie on the first face's line.
    Collinear { faces: [String; 2] },
    /// A corner lies on a face's line, or that line pushed outwards by the `offset` parameter
    /// times `offset_scale` (0.5 puts it on the centreline of a wall `offset` thick).
    PointOnFace {
        point: String,
        face: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        offset: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        offset_scale: Option<f64>,
    },
}

impl Relation {
    pub fn kind(&self) -> &'static str {
        match self {
            Relation::Horizontal { .. } => "horizontal",
            Relation::Vertical { .. } => "vertical",
            Relation::Angle { .. } => "angle",
            Relation::ParallelOffset { .. } => "parallel_offset",
            Relation::Collinear { .. } => "collinear",
            Relation::PointOnFace { .. } => "point_on_face",
        }
    }

    /// Faces and corners the relation names, for reports.
    pub fn subjects(&self) -> Vec<String> {
        match self {
            Relation::Horizontal { face, points } | Relation::Vertical { face, points } => face
                .iter()
                .cloned()
                .chain(points.iter().flat_map(|p| p.iter().cloned()))
                .collect(),
            Relation::Angle { face, .. } => vec![face.clone()],
            Relation::ParallelOffset { faces, .. } | Relation::Collinear { faces } => {
                faces.to_vec()
            }
            Relation::PointOnFace { point, face, .. } => vec![point.clone(), face.clone()],
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Dimension {
    #[serde(flatten)]
    pub target: DimTarget,
    pub value: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sigma: Option<f64>,
    pub source: String,
    /// When the reading was taken, ISO 8601.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DimTarget {
    /// Length of a face, corner to corner.
    Length { face: String },
    /// Perpendicular distance from the line of face `from` to the corners of face `to`, or to the
    /// corner `to`.
    Distance { from: String, to: String },
    /// Straight-line distance between two corners, such as a room diagonal.
    Between { a: String, b: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OpeningKind {
    Window,
    Door,
    DoubleDoor,
    Panel,
    Open,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Opening {
    pub id: String,
    pub face: String,
    /// The corner of `face` that `offset` is measured from.
    pub from: String,
    pub kind: OpeningKind,
    pub offset: Field,
    pub width: Field,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<Field>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sill: Option<Field>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub swing: Option<Tag>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

impl Opening {
    pub fn fields(&self) -> Vec<(&'static str, &Field)> {
        let mut out = vec![("offset", &self.offset), ("width", &self.width)];
        if let Some(h) = &self.height {
            out.push(("height", h));
        }
        if let Some(s) = &self.sill {
            out.push(("sill", s));
        }
        out
    }
}

/// A measured opening value: a number with its source, or a pointer to a parameter.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Field {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub param: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sigma: Option<f64>,
    /// When `value` was read, ISO 8601.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Tag {
    pub value: String,
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Reference {
    PlanImage(PlanImage),
    OccupancyMap(OccupancyMap),
}

impl Reference {
    pub fn sigma(&self) -> f64 {
        match self {
            Reference::PlanImage(r) => r.sigma,
            Reference::OccupancyMap(r) => r.sigma,
        }
    }
}

/// A scaled plan drawing with corner pixel picks.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlanImage {
    pub image: String,
    /// The rendition of `image` the picks are in; the image itself when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame: Option<ImageFrame>,
    pub sigma: f64,
    pub scale: Vec<ScaleAnchor>,
    pub origin: ImageOrigin,
    pub corners: IndexMap<String, [f64; 2]>,
    /// Room areas the drawing states, m², by room id.
    #[serde(default)]
    pub areas: IndexMap<String, f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stated_area: Option<StatedArea>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// The image turned clockwise by `rotate_deg`, then resized to `width` × `height` pixels.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImageFrame {
    pub width: f64,
    pub height: f64,
    #[serde(default)]
    pub rotate_deg: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// Gross floor areas the document states, m².
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StatedArea {
    pub internal: f64,
    pub external: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Axis {
    X,
    Y,
    /// One scale for both axes, from the straight distance between the two points.
    Both,
}

/// Pixels per metre along one image axis: the span between two points is `m` metres. The points
/// are the picks of corners `from` and `to`, or two pixels in `points`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScaleAnchor {
    pub axis: Axis,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub points: Option<[[f64; 2]; 2]>,
    pub m: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

impl ScaleAnchor {
    /// The two pixels the anchor spans; `None` when a corner it names has no pick.
    pub fn span(&self, picks: &IndexMap<String, [f64; 2]>) -> Option<[[f64; 2]; 2]> {
        match (&self.points, &self.from, &self.to) {
            (Some(p), None, None) => Some(*p),
            (None, Some(a), Some(b)) => Some([*picks.get(a)?, *picks.get(b)?]),
            _ => None,
        }
    }

    /// Pixels per metre along `axis`.
    pub fn pixels_per_metre(&self, picks: &IndexMap<String, [f64; 2]>) -> Option<f64> {
        let [a, b] = self.span(picks)?;
        let d = match self.axis {
            Axis::X => (b[0] - a[0]).abs(),
            Axis::Y => (b[1] - a[1]).abs(),
            Axis::Both => (b[0] - a[0]).hypot(b[1] - a[1]),
        };
        Some(d / self.m)
    }
}

/// The corner whose pick maps to the plan origin.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImageOrigin {
    pub corner: String,
}

/// A robot occupancy map with straight wall segments assigned to faces. The solver fits a
/// similarity transform from map to plan.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OccupancyMap {
    pub image: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub yaml: Option<String>,
    pub resolution: f64,
    pub sigma: f64,
    pub initial: MapInitial,
    #[serde(default)]
    pub segments: Vec<Segment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// Initial guess for the map-to-plan transform: rotation, scale, and the map point that lands on
/// the plan origin.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MapInitial {
    pub rotation_deg: f64,
    pub scale: f64,
    pub origin_at: [f64; 2],
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// A wall segment in map metres: x is the pixel column times `resolution`, y the row times
/// `resolution`, so y runs down the image.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Segment {
    pub face: String,
    pub a: [f64; 2],
    pub b: [f64; 2],
}

impl Measurements {
    /// Parses and validates a measurements file. A field the format does not define is an error.
    pub fn from_json(s: &str) -> Result<Self, crate::Error> {
        let raw: Value = serde_json::from_str(s)?;
        let m: Measurements = serde_json::from_value(raw.clone())?;
        if let Some(path) = unknown_field(&raw, &serde_json::to_value(&m)?, "") {
            return Err(crate::Error::Model(format!("unknown field {path}")));
        }
        m.validate()?;
        Ok(m)
    }

    pub fn tape_sigma(&self) -> f64 {
        self.settings.sigma.tape
    }

    /// What the source id names; `None` when it names nothing.
    pub fn evidence(&self, id: &str) -> Option<Evidence> {
        match (self.sources.get(id), self.references.get(id)) {
            (Some(s), _) => Some(Evidence::Source(s.kind)),
            (None, Some(Reference::PlanImage(_))) => Some(Evidence::PlanImage),
            (None, Some(Reference::OccupancyMap(_))) => Some(Evidence::OccupancyMap),
            (None, None) => None,
        }
    }

    /// Checks that every id the file uses is defined.
    pub fn validate(&self) -> Result<(), crate::Error> {
        self.validate_rooms()?;
        self.validate_floors()?;
        self.validate_faces()?;
        self.validate_constraints()?;
        self.validate_dimensions()?;
        self.validate_openings()?;
        self.validate_references()?;
        self.validate_sources()
    }

    fn need_source(&self, id: &str, ctx: &str) -> Result<(), crate::Error> {
        match self.evidence(id) {
            Some(_) => Ok(()),
            None => invalid(format!(
                "{ctx}: source {id} is neither in sources nor a reference"
            )),
        }
    }

    /// Every `source` names a source or a reference, and no id is both.
    fn validate_sources(&self) -> Result<(), crate::Error> {
        if let Some(id) = self
            .sources
            .keys()
            .find(|id| self.references.contains_key(*id))
        {
            return invalid(format!("source {id} is also a reference"));
        }
        for (name, p) in &self.parameters {
            self.need_source(&p.source, &format!("parameter {name}"))?;
        }
        for (i, c) in self.constraints.iter().enumerate() {
            self.need_source(&c.source, &format!("constraint {i}"))?;
        }
        for (i, d) in self.dimensions.iter().enumerate() {
            self.need_source(&d.source, &format!("dimension {i}"))?;
        }
        for o in &self.openings {
            for (field, f) in o.fields() {
                let ctx = format!("opening {}.{field}", o.id);
                match (&f.param, &f.source) {
                    (Some(_), None) => {}
                    (None, Some(s)) => self.need_source(s, &ctx)?,
                    _ => return invalid(format!("{ctx}: give either param or source")),
                }
            }
            if let Some(t) = &o.swing {
                self.need_source(&t.source, &format!("opening {}.swing", o.id))?;
            }
        }
        Ok(())
    }

    fn need_corner(&self, c: &str, ctx: &str) -> Result<(), crate::Error> {
        match self.sketch.contains_key(c) {
            true => Ok(()),
            false => invalid(format!("{ctx}: corner {c} has no sketch position")),
        }
    }

    /// A corner the solve estimates: sketched and in a room.
    fn need_room_corner(&self, c: &str, ctx: &str) -> Result<(), crate::Error> {
        self.need_corner(c, ctx)?;
        match self
            .rooms
            .values()
            .any(|r| r.corners.iter().any(|rc| rc == c))
        {
            true => Ok(()),
            false => invalid(format!("{ctx}: corner {c} is in no room")),
        }
    }

    fn need_face(&self, f: &str, ctx: &str) -> Result<(), crate::Error> {
        match self.faces.contains_key(f) {
            true => Ok(()),
            false => invalid(format!("{ctx}: unknown face {f}")),
        }
    }

    fn need_param(&self, p: &str, ctx: &str) -> Result<(), crate::Error> {
        match self.parameters.contains_key(p) {
            true => Ok(()),
            false => invalid(format!("{ctx}: unknown parameter {p}")),
        }
    }

    fn validate_rooms(&self) -> Result<(), crate::Error> {
        for (id, room) in &self.rooms {
            if !self.floors.contains_key(&room.floor) {
                return invalid(format!("room {id}: unknown floor {}", room.floor));
            }
            if room.corners.len() < 3 {
                return invalid(format!("room {id}: fewer than 3 corners"));
            }
            for c in &room.corners {
                self.need_corner(c, &format!("room {id}"))?;
            }
            let poly: Vec<[f64; 2]> = room.corners.iter().map(|c| self.sketch[c]).collect();
            if crate::plan::signed_area(&poly) <= 0.0 {
                return invalid(format!(
                    "room {id}: corners must run clockwise on the plan (x east, y south); in the sketch they run anticlockwise"
                ));
            }
        }
        Ok(())
    }

    fn validate_floors(&self) -> Result<(), crate::Error> {
        if self.floors.len() != 1 {
            return invalid(format!(
                "{} floors: the solve handles exactly one floor",
                self.floors.len()
            ));
        }
        for (id, f) in &self.floors {
            let ctx = format!("floor {id}");
            self.need_param(&f.height, &ctx)?;
            if self.parameters[&f.height].unit() != Unit::M {
                return invalid(format!("{ctx}: height parameter {} needs unit m", f.height));
            }
            self.need_room_corner(&f.origin.corner, &format!("{ctx} origin"))?;
            let on_floor = self
                .rooms
                .values()
                .any(|r| r.floor == *id && r.corners.contains(&f.origin.corner));
            if !on_floor {
                return invalid(format!(
                    "{ctx}: origin corner {} is in no room on this floor",
                    f.origin.corner
                ));
            }
        }
        Ok(())
    }

    fn validate_faces(&self) -> Result<(), crate::Error> {
        for (id, f) in &self.faces {
            let Some(room) = self.rooms.get(&f.room) else {
                return invalid(format!("face {id}: unknown room {}", f.room));
            };
            let n = room.corners.len();
            let ia = room.corners.iter().position(|c| *c == f.from);
            let ib = room.corners.iter().position(|c| *c == f.to);
            match (ia, ib) {
                (Some(a), Some(b)) if (a + 1) % n == b || (b + 1) % n == a => {}
                _ => {
                    return invalid(format!(
                        "face {id}: {} and {} are not neighbours in room {}",
                        f.from, f.to, f.room
                    ))
                }
            }
            if room.kind == RoomKind::Outdoor && f.kind != FaceKind::Open {
                return invalid(format!(
                    "face {id}: a face of outdoor room {} must be open; the wall it lies against \
                     belongs to the indoor room",
                    f.room
                ));
            }
            if let Some(t) = &f.thickness {
                self.need_param(t, &format!("face {id}"))?;
                if f.kind == FaceKind::Open {
                    return invalid(format!("face {id}: an open face carries no wall thickness"));
                }
            }
        }
        Ok(())
    }

    fn validate_constraints(&self) -> Result<(), crate::Error> {
        for (i, c) in self.constraints.iter().enumerate() {
            let ctx = format!("constraint {i} ({})", c.relation.kind());
            if c.basis == Basis::Assumed && c.sigma.is_none() {
                return invalid(format!("{ctx}: an assumed constraint needs a sigma"));
            }
            match &c.relation {
                Relation::Horizontal { face, points } | Relation::Vertical { face, points } => {
                    match (face, points) {
                        (Some(f), None) => self.need_face(f, &ctx)?,
                        (None, Some([a, b])) => {
                            self.need_room_corner(a, &ctx)?;
                            self.need_room_corner(b, &ctx)?;
                        }
                        _ => return invalid(format!("{ctx}: give either face or points")),
                    }
                }
                Relation::Angle { face, param } => {
                    self.need_face(face, &ctx)?;
                    let Some((name, _)) = parse_angle_param(param) else {
                        return invalid(format!("{ctx}: bad param {param}"));
                    };
                    self.need_param(name, &ctx)?;
                    if self.parameters[name].unit() != Unit::Deg {
                        return invalid(format!("{ctx}: angle parameter {name} needs unit deg"));
                    }
                }
                Relation::ParallelOffset { faces, thickness } => {
                    self.need_face(&faces[0], &ctx)?;
                    self.need_face(&faces[1], &ctx)?;
                    self.need_param(thickness, &ctx)?;
                }
                Relation::Collinear { faces } => {
                    self.need_face(&faces[0], &ctx)?;
                    self.need_face(&faces[1], &ctx)?;
                }
                Relation::PointOnFace {
                    point,
                    face,
                    offset,
                    offset_scale,
                } => {
                    if offset_scale.is_some() && offset.is_none() {
                        return invalid(format!("{ctx}: offset_scale without an offset"));
                    }
                    self.need_room_corner(point, &ctx)?;
                    self.need_face(face, &ctx)?;
                    if let Some(o) = offset {
                        self.need_param(o, &ctx)?;
                    }
                }
            }
        }
        Ok(())
    }

    fn validate_dimensions(&self) -> Result<(), crate::Error> {
        for (i, d) in self.dimensions.iter().enumerate() {
            let ctx = format!("dimension {i}");
            match &d.target {
                DimTarget::Length { face } => self.need_face(face, &ctx)?,
                DimTarget::Between { a, b } => {
                    self.need_room_corner(a, &ctx)?;
                    self.need_room_corner(b, &ctx)?;
                }
                DimTarget::Distance { from, to } => {
                    self.need_face(from, &ctx)?;
                    if !self.faces.contains_key(to) {
                        self.need_room_corner(to, &ctx)?;
                    }
                }
            }
        }
        Ok(())
    }

    fn validate_openings(&self) -> Result<(), crate::Error> {
        for o in &self.openings {
            let ctx = format!("opening {}", o.id);
            self.need_face(&o.face, &ctx)?;
            let f = &self.faces[&o.face];
            if o.from != f.from && o.from != f.to {
                return invalid(format!(
                    "{ctx}: {} is not a corner of face {}",
                    o.from, o.face
                ));
            }
            for (_, fld) in o.fields() {
                if let Some(p) = &fld.param {
                    self.need_param(p, &ctx)?;
                }
            }
        }
        Ok(())
    }

    fn validate_references(&self) -> Result<(), crate::Error> {
        for (id, r) in &self.references {
            let ctx = format!("reference {id}");
            match r {
                Reference::PlanImage(p) => {
                    let n = |axis| p.scale.iter().filter(|a| a.axis == axis).count();
                    let (x, y, both) = (n(Axis::X), n(Axis::Y), n(Axis::Both));
                    if !matches!((x, y, both), (1, 1, 0) | (0, 0, 1)) {
                        return invalid(format!(
                            "{ctx}: needs one x and one y scale anchor, or one for both axes; \
                             has {x} x, {y} y, {both} both"
                        ));
                    }
                    if let Some(a) = p.scale.iter().find(|a| !a.m.is_finite() || a.m <= 0.0) {
                        return invalid(format!("{ctx}: scale anchor of {} m", a.m));
                    }
                    for a in &p.scale {
                        match (&a.points, &a.from, &a.to) {
                            (Some(_), None, None) => {}
                            (None, Some(f), Some(t)) => {
                                for c in [f, t] {
                                    if !p.corners.contains_key(c) {
                                        return invalid(format!(
                                            "{ctx}: scale corner {c} has no pick"
                                        ));
                                    }
                                }
                            }
                            _ => {
                                return invalid(format!(
                                    "{ctx}: a scale anchor gives either from and to, or points"
                                ))
                            }
                        }
                        if a.pixels_per_metre(&p.corners) == Some(0.0) {
                            return invalid(format!("{ctx}: a scale anchor spans no pixels"));
                        }
                    }
                    if !p.corners.contains_key(&p.origin.corner) {
                        return invalid(format!("{ctx}: origin corner has no pick"));
                    }
                }
                Reference::OccupancyMap(m) => {
                    for s in &m.segments {
                        self.need_face(&s.face, &ctx)?;
                    }
                }
            }
        }
        Ok(())
    }
}

/// Path of the first key in `raw` that the typed model dropped, found by comparing the file with
/// the model written back out. serde's `deny_unknown_fields` cannot do this because constraints
/// and dimensions flatten their kind's fields. A key may be absent from `known` when its value is
/// null or false, since the model skips empty options and false flags when it writes.
fn unknown_field(raw: &Value, known: &Value, path: &str) -> Option<String> {
    match (raw, known) {
        (Value::Object(r), Value::Object(k)) => r.iter().find_map(|(key, v)| {
            let p = match path {
                "" => key.clone(),
                _ => format!("{path}.{key}"),
            };
            match k.get(key) {
                Some(kv) => unknown_field(v, kv, &p),
                None if matches!(v, Value::Null | Value::Bool(false)) => None,
                None => Some(p),
            }
        }),
        (Value::Array(r), Value::Array(k)) => r
            .iter()
            .zip(k)
            .enumerate()
            .find_map(|(i, (v, kv))| unknown_field(v, kv, &format!("{path}[{i}]"))),
        _ => None,
    }
}

fn invalid(s: String) -> Result<(), crate::Error> {
    Err(crate::Error::Model(s))
}

/// Splits an angle reference such as `theta+90` into the parameter name and an offset in degrees.
pub fn parse_angle_param(s: &str) -> Option<(&str, f64)> {
    let s = s.trim();
    match s.find(['+', '-']) {
        None => Some((s, 0.0)),
        Some(i) => {
            let off: f64 = s[i..].replace(' ', "").parse().ok()?;
            Some((s[..i].trim(), off))
        }
    }
}
