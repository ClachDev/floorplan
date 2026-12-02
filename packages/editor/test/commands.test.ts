import { describe, expect, it } from "vitest";
import * as cmd from "../src/commands.js";
import { History } from "../src/history.js";
import type { Measurements, Opening, PlanImage } from "../src/types.js";
import { checked, real, solved } from "./fixture.js";

const DATE = "2026-12-02T10:00:00.000Z";

/** Applies `edit` through a history, checks the result solves, then undoes and redoes it. */
function roundTrip(doc: Measurements, edit: (d: Measurements) => Measurements): Measurements {
  const h = new History(doc);
  const before = JSON.stringify(doc);
  const next = h.push(edit(doc));
  expect(JSON.stringify(doc)).toBe(before);
  solved(next);
  expect(h.undo()).toBe(doc);
  expect(JSON.stringify(h.current)).toBe(before);
  expect(h.redo()).toBe(next);
  return next;
}

describe("dimensions", () => {
  it("adds a timestamped tape length and removes it", () => {
    const doc = real();
    const dim = cmd.tapeDimension(doc, { kind: "length", face: "W_w" }, 1.234, DATE);
    const next = roundTrip(doc, (d) => cmd.addDimension(d, dim));
    expect(next.dimensions.at(-1)).toEqual({ kind: "length", face: "W_w", value: 1.234, sigma: 0.01, source: "tape", date: DATE });
    const removed = roundTrip(next, (d) => cmd.removeDimension(d, d.dimensions.length - 1));
    expect(removed.dimensions).toEqual(doc.dimensions);
  });

  it("adds a face-to-face distance and a corner-to-corner reading", () => {
    const doc = real();
    const next = roundTrip(doc, (d) => cmd.addDimension(d, cmd.tapeDimension(d, { kind: "distance", from: "K_n", to: "K_s" }, 2.83, DATE)));
    expect(next.dimensions.at(-1)).toMatchObject({ kind: "distance", from: "K_n", to: "K_s" });
    const diag = roundTrip(next, (d) => cmd.addDimension(d, cmd.tapeDimension(d, { kind: "between", a: "K_nw", b: "K_se" }, 5.12, DATE)));
    expect(diag.dimensions.at(-1)).toMatchObject({ kind: "between", a: "K_nw", b: "K_se" });
  });
});

describe("constraints", () => {
  it("adds, edits and removes a constraint", () => {
    const doc = real();
    const next = roundTrip(doc, (d) => cmd.addConstraint(d, { kind: "collinear", faces: ["K_e", "B_e"], basis: "candidate", source: "site" }));
    const i = next.constraints.length - 1;
    const assumed = roundTrip(next, (d) => cmd.updateConstraint(d, i, { basis: "assumed", sigma: 0.02, note: "looks flush" }));
    expect(assumed.constraints[i]).toMatchObject({ basis: "assumed", sigma: 0.02, note: "looks flush" });
    const observed = roundTrip(assumed, (d) => cmd.updateConstraint(d, i, { basis: "observed" }));
    expect(observed.constraints[i].sigma).toBeUndefined();
    const removed = roundTrip(observed, (d) => cmd.removeConstraint(d, i));
    expect(removed.constraints).toEqual(doc.constraints);
  });

  it("adds a sketch source with the first sketch constraint", () => {
    const doc = real();
    expect(doc.sources.sketch).toBeUndefined();
    const next = roundTrip(doc, (d) => cmd.addConstraint(d, { kind: "horizontal", face: "C_n", basis: "observed", source: "sketch" }));
    expect(next.sources.sketch.kind).toBe("sketch");
    expect(checked(next).unverified.some((u) => u.source === "sketch" && u.subjects.includes("C_n"))).toBe(true);
  });

  it("points faces at one thickness parameter", () => {
    const next = roundTrip(real(), (d) => cmd.sameThickness(d, ["K_w", "K_n"]));
    expect(next.faces.K_n.thickness).toBe(next.faces.K_w.thickness);
  });
});

describe("openings", () => {
  const door: Opening = {
    id: "kitchen.o1",
    face: "K_e",
    from: "K_ne",
    kind: "door",
    offset: { value: 0.4, source: "tape", date: DATE },
    width: { value: 0.8, source: "tape", date: DATE },
    swing: { value: "in", source: "site" },
  };

  it("adds, edits and removes an opening", () => {
    const doc = real();
    expect(cmd.newOpeningId(doc, "K_e")).toBe("kitchen.o1");
    const next = roundTrip(doc, (d) => cmd.addOpening(d, door));
    expect(() => cmd.addOpening(next, door)).toThrow(/exists/);
    const edited = roundTrip(next, (d) => cmd.updateOpening(d, "kitchen.o1", { sill: { value: 0.9, source: "tape" }, swing: undefined }));
    const o = edited.openings.find((x) => x.id === "kitchen.o1")!;
    expect(o.sill?.value).toBe(0.9);
    expect("swing" in o).toBe(false);
    const removed = roundTrip(edited, (d) => cmd.removeOpening(d, "kitchen.o1"));
    expect(removed.openings).toEqual(doc.openings);
  });
});

describe("rooms", () => {
  const square: [number, number][] = [
    [3, 0],
    [5, 0],
    [5, 2],
    [3, 2],
  ];

  it("adds a room drawn either way round, clockwise on the plan", () => {
    for (const points of [square, [...square].reverse()]) {
      const doc = real();
      let added: cmd.AddedRoom | null = null;
      const next = roundTrip(doc, (d) => (added = cmd.addRoom(d, { points })).doc);
      const { room, faces } = added!;
      expect(room).toBe("r1");
      expect(faces).toHaveLength(4);
      expect(next.rooms.r1.corners.map((c) => next.sketch[c])).toEqual(square);
      for (const f of faces) expect(next.faces[f]).toMatchObject({ room: "r1", thickness: "t_int", kind: "interior" });
    }
  });

  it("turns snaps into sketch constraints on the new faces and corners", () => {
    const { doc, faces, corners } = cmd.addRoom(real(), {
      points: square,
      inferred: [
        { kind: "horizontal", edge: 0 },
        { kind: "vertical", edge: 1 },
        { kind: "angle", edge: 2, param: "alpha" },
        { kind: "collinear", edge: 3, face: "L_e" },
        { kind: "point_on_face", point: 0, face: "L_n" },
      ],
    });
    solved(doc);
    const added = doc.constraints.slice(real().constraints.length);
    expect(added.every((c) => c.source === "sketch" && c.basis === "observed")).toBe(true);
    expect(added.map((c) => c.kind)).toEqual(["horizontal", "vertical", "angle", "collinear", "point_on_face"]);
    expect(added[0]).toMatchObject({ face: faces[0] });
    expect(added[3]).toMatchObject({ faces: ["L_e", faces[3]] });
    expect(added[4]).toMatchObject({ point: corners[0], face: "L_n" });
  });

  it("splits a face and carries its readings and constraints", () => {
    const doc = real();
    let split: cmd.SplitFace | null = null;
    const next = roundTrip(doc, (d) => (split = cmd.splitFace(d, "K_s", [-5, 8.308])).doc);
    const { corner, face } = split!;
    expect(next.rooms.kitchen.corners).toEqual(["K_nw", "K_ne", "K_se", corner, "K_sw"]);
    expect(next.faces.K_s.to).toBe(corner);
    expect(next.faces[face]).toMatchObject({ from: corner, to: "K_sw", thickness: "t_ext" });
    expect(next.constraints.some((c) => c.kind === "horizontal" && c.face === face)).toBe(true);
    expect(next.dimensions.find((d) => d.kind === "between" && d.a === "K_se" && d.b === "K_sw")?.value).toBe(4.134);
    expect(next.openings.find((o) => o.id === "kitchen.w2")?.face).toBe("K_s");
    expect(next.openings.find((o) => o.id === "kitchen.w1")?.face).toBe(face);
  });

  it("deletes a room and everything that names it", () => {
    const doc = real();
    const next = roundTrip(doc, (d) => cmd.removeRoom(d, "kitchen"));
    expect(next.rooms.kitchen).toBeUndefined();
    expect(Object.keys(next.sketch).some((c) => c.startsWith("K_"))).toBe(false);
    expect(Object.values(next.faces).some((f) => f.room === "kitchen")).toBe(false);
    expect(JSON.stringify(next.constraints)).not.toMatch(/"K_/);
    expect(next.openings.some((o) => o.face.startsWith("K_"))).toBe(false);
    expect(() => cmd.removeRoom(doc, "living")).toThrow(/origin/);
  });

  it("renames a room", () => {
    const next = roundTrip(real(), (d) => cmd.updateRoom(d, "office", { name: "Study" }));
    expect(next.rooms.office.name).toBe("Study");
  });
});

describe("references", () => {
  const image: PlanImage = {
    kind: "plan_image",
    image: "data/sketch.png",
    sigma: 0.12,
    scale: [{ axis: "both", points: [[10, 10], [310, 410]], m: 5 }],
    origin: { corner: "L_ne" },
    corners: { L_ne: [400, 100] },
  };

  it("adds a plan image, picks a corner and removes it", () => {
    const doc = real();
    const next = roundTrip(doc, (d) => cmd.addReference(d, "sketch", image));
    expect(() => cmd.addReference(next, "tape", image)).toThrow(/already/);
    const picked = roundTrip(next, (d) => cmd.pickCorner(d, "sketch", "L_nw", [0, 100]));
    expect((picked.references.sketch as PlanImage).corners.L_nw).toEqual([0, 100]);
    const removed = roundTrip(picked, (d) => cmd.removeReference(d, "sketch"));
    expect(removed.references).toEqual(doc.references);
  });

  it("refuses to remove a reference that readings cite", () => {
    expect(() => cmd.removeReference(real(), "home_report_2020")).toThrow(/cite/);
  });

  it("assigns an occupancy-map segment to a face", () => {
    const doc = real();
    const next = roundTrip(doc, (d) => cmd.addSegment(d, "mote_2026_08_02", { face: "K_s", a: [4.5, 8.6], b: [8.5, 8.6] }));
    const map = next.references.mote_2026_08_02;
    expect(map.kind === "occupancy_map" && map.segments.at(-1)).toEqual({ face: "K_s", a: [4.5, 8.6], b: [8.5, 8.6] });
  });
});

describe("survey readings", () => {
  it("enters a face length, a parameter and an opening field from check()", () => {
    let doc = real();
    doc = roundTrip(doc, (d) => cmd.recordReading(d, { kind: "face_length", target: "W_w" }, 1.05, DATE));
    expect(doc.dimensions.at(-1)).toMatchObject({ kind: "length", face: "W_w", value: 1.05, source: "tape", date: DATE });
    doc = roundTrip(doc, (d) => cmd.recordReading(d, { kind: "parameter", target: "door_height" }, 1.98, DATE));
    expect(doc.parameters.door_height).toMatchObject({ prior: 1.98, sigma: 0.01, source: "tape", date: DATE });
    doc = roundTrip(doc, (d) => cmd.recordReading(d, { kind: "opening_field", target: "office.w1", field: "offset" }, 0.31, DATE));
    expect(doc.openings.find((o) => o.id === "office.w1")?.offset).toEqual({ value: 0.31, source: "tape", date: DATE });
    const report = checked(doc);
    for (const id of ["face:W_w", "parameter:door_height", "opening:office.w1.offset"]) expect(report.items.find((i) => i.id === id)?.passing).toBe(true);
  });
});

describe("parameters and corners", () => {
  it("sets a parameter's prior and sigma, and moves a corner's sketch", () => {
    const doc = real();
    const next = roundTrip(doc, (d) => cmd.setParameter(d, "t_int", { ...d.parameters.t_int, prior: 0.11, sigma: 0.005, source: "tape" }));
    expect(next.parameters.t_int).toMatchObject({ prior: 0.11, sigma: 0.005, source: "tape" });
    const moved = roundTrip(next, (d) => cmd.moveCorner(d, "C_se", [-7.4, 5.9]));
    expect(moved.sketch.C_se).toEqual([-7.4, 5.9]);
    expect(() => cmd.removeParameter(doc, "t_int")).toThrow(/in use/);
  });
});

describe("a new survey", () => {
  const square = (x: number, y: number, s = 4): [number, number][] => [
    [x, y],
    [x + s, y],
    [x + s, y + s],
    [x, y + s],
  ];

  it("starts blank, and its first room adds the floor, its origin and assumed parameters", () => {
    const blank = cmd.newSurvey();
    expect(cmd.isBlank(blank)).toBe(true);
    const r = cmd.addRoom(blank, { points: square(3, 2) });
    expect(cmd.isBlank(r.doc)).toBe(false);
    expect(r.shift).toEqual([-3, -2]);
    expect(r.doc.sketch[r.corners[0]]).toEqual([0, 0]);
    const [floor] = Object.values(r.doc.floors);
    expect(floor.origin.corner).toBe(r.corners[0]);
    const thickness = r.doc.faces[r.faces[0]].thickness!;
    for (const p of [thickness, floor.height]) expect(r.doc.parameters[p]).toMatchObject({ unit: "m", source: "assumed" });
    expect(r.doc.sources.assumed.kind).toBe("assumed");
    const plan = solved(r.doc);
    expect(plan.vertices[r.corners[2]][0]).toBeCloseTo(4, 6);
  });

  it("gives later rooms the same floor and wall thickness, unshifted", () => {
    const first = cmd.addRoom(cmd.newSurvey(), { points: square(0, 0) });
    const second = cmd.addRoom(first.doc, { points: square(4.1, 0) });
    expect(second.shift).toEqual([0, 0]);
    expect(Object.keys(second.doc.floors)).toHaveLength(1);
    expect(Object.keys(second.doc.parameters)).toHaveLength(2);
    expect(second.doc.faces[second.faces[0]].thickness).toBe(first.doc.faces[first.faces[0]].thickness);
    solved(second.doc);
  });

  it("takes the default thickness from the faces, not from a name", () => {
    const doc = real();
    const counts = new Map<string, number>();
    for (const f of Object.values(doc.faces)) if (f.kind === "interior" && f.thickness) counts.set(f.thickness, (counts.get(f.thickness) ?? 0) + 1);
    const most = [...counts].sort((a, b) => b[1] - a[1])[0][0];
    expect(cmd.defaultThickness(doc)).toBe(most);
    expect(cmd.defaultThickness(cmd.newSurvey())).toBeNull();
  });
});
