import { describe, expect, it } from "vitest";
import * as cmd from "../src/commands.js";
import { History } from "../src/history.js";
import type { Measurements, Opening, PlanImage, Vec2 } from "../src/types.js";
import { EXAMPLES, checked, clearing, direction, example, occupancyMap, rooms, solved, walledFaces } from "./fixture.js";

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

const mid = (a: Vec2, b: Vec2): Vec2 => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];

describe.each(EXAMPLES)("%s", (name) => {
  const base = example(name);
  const plan = solved(base);
  const walled = walledFaces(base, plan);
  const { origin: originRoom, other: otherRoom } = rooms(base);

  describe("dimensions", () => {
    it("adds a timestamped tape length at the solved length and removes it", () => {
      const face = walled[0];
      const value = Math.round(plan.faces[face].length * 1000) / 1000;
      const dim = cmd.tapeDimension(base, { kind: "length", face }, value, DATE);
      const next = roundTrip(base, (d) => cmd.addDimension(d, dim));
      expect(next.dimensions.at(-1)).toEqual({ kind: "length", face, value, sigma: base.settings.sigma?.tape ?? 0.01, source: "tape", date: DATE });
      const removed = roundTrip(next, (d) => cmd.removeDimension(d, d.dimensions.length - 1));
      expect(removed.dimensions).toEqual(base.dimensions);
    });

    it("adds a face-to-face distance and a corner-to-corner reading", () => {
      const [f, g] = Object.keys(base.faces).filter((id) => base.faces[id].room === originRoom);
      const next = roundTrip(base, (d) => cmd.addDimension(d, cmd.tapeDimension(d, { kind: "distance", from: f, to: g }, 1, DATE)));
      expect(next.dimensions.at(-1)).toMatchObject({ kind: "distance", from: f, to: g });
      const [a, , c] = base.rooms[originRoom].corners;
      const span = Math.hypot(plan.vertices[c][0] - plan.vertices[a][0], plan.vertices[c][1] - plan.vertices[a][1]);
      const diag = roundTrip(next, (d) => cmd.addDimension(d, cmd.tapeDimension(d, { kind: "between", a, b: c }, span, DATE)));
      expect(diag.dimensions.at(-1)).toMatchObject({ kind: "between", a, b: c });
    });
  });

  describe("constraints", () => {
    it("adds, edits and removes a constraint", () => {
      const [f, g] = walled;
      const next = roundTrip(base, (d) => cmd.addConstraint(d, { kind: "collinear", faces: [f, g], basis: "candidate", source: "tape" }));
      const i = next.constraints.length - 1;
      const assumed = roundTrip(next, (d) => cmd.updateConstraint(d, i, { basis: "candidate", sigma: 0.02, note: "looks flush" }));
      expect(assumed.constraints[i].sigma).toBeUndefined();
      const sure = roundTrip(next, (d) => cmd.updateConstraint(d, i, { basis: "assumed", sigma: 0.02, note: "looks flush" }));
      expect(sure.constraints[i]).toMatchObject({ basis: "assumed", sigma: 0.02, note: "looks flush" });
      const removed = roundTrip(next, (d) => cmd.removeConstraint(d, i));
      expect(removed.constraints).toEqual(base.constraints);
    });

    it("adds a sketch source with the first sketch constraint, and check() lists it as unverified", () => {
      expect(base.sources.sketch).toBeUndefined();
      const face = walled.find((f) => Math.min(direction(plan, base, f), 180 - direction(plan, base, f)) < 0.5)!;
      const next = roundTrip(base, (d) => cmd.addConstraint(d, { kind: "horizontal", face, basis: "observed", source: "sketch" }));
      expect(next.sources.sketch.kind).toBe("sketch");
      expect(checked(next).unverified.some((u) => u.source === "sketch" && u.subjects.includes(face))).toBe(true);
    });

    it("points faces at one thickness parameter", () => {
      const [f, g] = walled.filter((x) => base.faces[x].thickness !== base.faces[walled[0]].thickness).concat(walled[0]).slice(-2);
      const next = roundTrip(base, (d) => cmd.sameThickness(d, [f, g]));
      expect(next.faces[g].thickness).toBe(next.faces[f].thickness);
    });
  });

  describe("openings", () => {
    it("adds, edits and removes an opening", () => {
      const face = walled.find((f) => !base.openings.some((o) => o.face === f))!;
      const id = cmd.newOpeningId(base, face);
      expect(id.startsWith(`${base.faces[face].room}.o`)).toBe(true);
      const door: Opening = {
        id,
        face,
        from: base.faces[face].from,
        kind: "door",
        offset: { value: 0.1, source: "tape", date: DATE },
        width: { value: 0.8, source: "tape", date: DATE },
        swing: { value: "in", source: "tape" },
      };
      const next = roundTrip(base, (d) => cmd.addOpening(d, door));
      expect(() => cmd.addOpening(next, door)).toThrow(/exists/);
      const edited = roundTrip(next, (d) => cmd.updateOpening(d, id, { sill: { value: 0.9, source: "tape" }, swing: undefined }));
      const o = edited.openings.find((x) => x.id === id)!;
      expect(o.sill?.value).toBe(0.9);
      expect("swing" in o).toBe(false);
      const removed = roundTrip(edited, (d) => cmd.removeOpening(d, id));
      expect(removed.openings).toEqual(base.openings);
    });
  });

  describe("rooms", () => {
    const [x, y] = clearing(plan);
    const square: Vec2[] = [
      [x, y],
      [x + 2, y],
      [x + 2, y + 2],
      [x, y + 2],
    ];

    it("adds a room drawn either way round, clockwise on the plan, with the usual wall", () => {
      for (const points of [square, [...square].reverse()]) {
        let added: cmd.AddedRoom | null = null;
        const next = roundTrip(base, (d) => (added = cmd.addRoom(d, { points })).doc);
        const { room, faces, shift } = added!;
        expect(shift).toEqual([0, 0]);
        expect(faces).toHaveLength(4);
        const stored = next.rooms[room].corners.map((c) => next.sketch[c]);
        stored.forEach((p, i) => expect(Math.hypot(p[0] - square[i][0], p[1] - square[i][1])).toBeLessThan(1e-4));
        for (const f of faces) expect(next.faces[f]).toMatchObject({ room, thickness: cmd.defaultThickness(base), kind: "interior" });
        expect(Object.keys(next.parameters)).toEqual(Object.keys(base.parameters));
      }
    });

    it("turns snaps into sketch constraints on the new faces and corners", () => {
      const [onto] = walled;
      const { doc, faces, corners } = cmd.addRoom(base, {
        points: square,
        inferred: [
          { kind: "horizontal", edge: 0 },
          { kind: "vertical", edge: 1 },
          { kind: "collinear", edge: 3, face: onto },
          { kind: "point_on_face", point: 0, face: onto },
        ],
      });
      solved(doc);
      const added = doc.constraints.slice(base.constraints.length);
      expect(added.every((c) => c.source === "sketch" && c.basis === "observed")).toBe(true);
      expect(added.map((c) => c.kind)).toEqual(["horizontal", "vertical", "collinear", "point_on_face"]);
      expect(added[0]).toMatchObject({ face: faces[0] });
      expect(added[2]).toMatchObject({ faces: [onto, faces[3]] });
      expect(added[3]).toMatchObject({ point: corners[0], face: onto });
    });

    it("splits a face and carries its readings and constraints", () => {
      const taped = (f: string) => base.dimensions.some((d) => d.kind === "length" && d.face === f);
      const faceId = walled.find(taped) ?? walled[0];
      const f = base.faces[faceId];
      const directed = base.constraints.filter((c) => (c.kind === "horizontal" || c.kind === "vertical" || c.kind === "angle") && c.face === faceId);
      let split: cmd.SplitFace | null = null;
      const next = roundTrip(base, (d) => (split = cmd.splitFace(d, faceId, mid(base.sketch[f.from], base.sketch[f.to]))).doc);
      const { corner, face } = split!;
      const ring = next.rooms[f.room].corners;
      expect(ring[(ring.indexOf(f.from) + 1) % ring.length]).toBe(corner);
      expect(next.faces[faceId].to).toBe(corner);
      expect(next.faces[face]).toMatchObject({ from: corner, to: f.to, thickness: f.thickness });
      if (directed.length) for (const c of directed) expect(next.constraints).toContainEqual({ ...c, face });
      else expect(next.constraints).toContainEqual({ kind: "collinear", faces: [faceId, face], basis: "observed", source: "sketch" });
      if (taped(faceId)) expect(next.dimensions.some((d) => d.kind === "between" && d.a === f.from && d.b === f.to)).toBe(true);
      expect(next.openings.filter((o) => o.face === faceId || o.face === face)).toHaveLength(base.openings.filter((o) => o.face === faceId).length);
      const moved = solved(next).vertices[corner];
      const [a, b] = [plan.vertices[f.from], plan.vertices[f.to]];
      expect(Math.hypot(moved[0] - (a[0] + b[0]) / 2, moved[1] - (a[1] + b[1]) / 2)).toBeLessThan(0.5);
    });

    it("deletes a room and everything that names it, but not the origin's room", () => {
      const room = base.rooms[otherRoom];
      const next = roundTrip(base, (d) => cmd.removeRoom(d, otherRoom));
      const faces = new Set(Object.keys(base.faces).filter((f) => base.faces[f].room === otherRoom));
      expect(next.rooms[otherRoom]).toBeUndefined();
      for (const c of room.corners) expect(next.sketch[c]).toBeUndefined();
      for (const f of faces) expect(next.faces[f]).toBeUndefined();
      for (const c of next.constraints) {
        const s = cmd.constraintSubjects(c);
        expect(s.faces.some((f) => faces.has(f)) || s.corners.some((x) => room.corners.includes(x))).toBe(false);
      }
      expect(next.openings.some((o) => faces.has(o.face))).toBe(false);
      expect(() => cmd.removeRoom(base, originRoom)).toThrow(/origin/);
    });

    it("renames a room", () => {
      const next = roundTrip(base, (d) => cmd.updateRoom(d, originRoom, { name: "Study" }));
      expect(next.rooms[originRoom].name).toBe("Study");
    });
  });

  describe("references", () => {
    const [first, second] = base.rooms[originRoom].corners;
    const image: PlanImage = {
      kind: "plan_image",
      image: "drawing.png",
      sigma: 0.12,
      scale: [{ axis: "both", points: [[10, 10], [310, 410]], m: 5 }],
      origin: { corner: first },
      corners: { [first]: [400, 100] },
    };

    it("adds a plan image, picks a corner and removes it", () => {
      const next = roundTrip(base, (d) => cmd.addReference(d, "drawing", image));
      expect(() => cmd.addReference(next, Object.keys(base.sources)[0], image)).toThrow(/already/);
      const picked = roundTrip(next, (d) => cmd.pickCorner(d, "drawing", second, [0, 100]));
      expect((picked.references.drawing as PlanImage).corners[second]).toEqual([0, 100]);
      const removed = roundTrip(picked, (d) => cmd.removeReference(d, "drawing"));
      expect(removed.references ?? {}).toEqual(base.references ?? {});
    });

    it("refuses to remove a reference that readings cite", () => {
      const withImage = cmd.addReference(base, "drawing", image);
      const cited = cmd.addDimension(withImage, { ...cmd.tapeDimension(withImage, { kind: "length", face: walled[0] }, plan.faces[walled[0]].length, DATE), source: "drawing" });
      expect(() => cmd.removeReference(cited, "drawing")).toThrow(/cite/);
    });

    it("assigns an occupancy-map segment to a face", () => {
      const doc = cmd.addReference(base, "scan", occupancyMap(base, plan, walled.slice(0, 4), 5, 1, [1, 1]));
      const seg = { face: walled[4], a: [4.5, 8.6] as Vec2, b: [8.5, 8.6] as Vec2 };
      const next = roundTrip(doc, (d) => cmd.addSegment(d, "scan", seg));
      const map = next.references.scan;
      expect(map.kind === "occupancy_map" && map.segments.at(-1)).toEqual(seg);
    });
  });

  describe("survey readings", () => {
    it("enters one reading of each kind check() reports, at its current value, and the item is then measured", () => {
      const report = checked(base);
      const items = new Map(report.items.map((i) => [i.id, i]));
      const itemId = (r: { kind: string; target: string; field?: string }) =>
        r.kind === "face_length" ? `face:${r.target}` : r.kind === "parameter" ? `parameter:${r.target}` : `opening:${r.target}.${r.field}`;
      // An unmeasured item of each kind: what the next-reading list offers, or on a complete survey
      // what a re-survey would retake.
      const steps = new Map<string, { kind: "face_length" | "parameter" | "opening_field"; target: string; field?: string }>();
      const order = [...report.items].sort((x, y) => Number(x.class === "measured") - Number(y.class === "measured"));
      for (const i of order) {
        if (i.value == null || steps.has(i.kind)) continue;
        const [, rest] = [i.id.slice(0, i.id.indexOf(":")), i.id.slice(i.id.indexOf(":") + 1)];
        if (i.kind === "opening_field") steps.set(i.kind, { kind: i.kind, target: rest.slice(0, rest.lastIndexOf(".")), field: rest.slice(rest.lastIndexOf(".") + 1) });
        else steps.set(i.kind, { kind: i.kind, target: rest });
      }
      expect(steps.size).toBeGreaterThan(0);
      let doc = base;
      for (const r of steps.values()) doc = roundTrip(doc, (d) => cmd.recordReading(d, r, items.get(itemId(r))!.value!, DATE));
      const after = new Map(checked(doc).items.map((i) => [i.id, i]));
      for (const r of steps.values()) expect(after.get(itemId(r))).toMatchObject({ class: "measured" });
      expect(JSON.stringify(doc).split(DATE).length - 1).toBe(steps.size);
    });
  });

  describe("parameters and corners", () => {
    it("sets a parameter's prior and sigma, and moves a corner's sketch", () => {
      const t = cmd.defaultThickness(base)!;
      const next = roundTrip(base, (d) => cmd.setParameter(d, t, { ...d.parameters[t], prior: 0.11, sigma: 0.005, source: "tape" }));
      expect(next.parameters[t]).toMatchObject({ prior: 0.11, sigma: 0.005, source: "tape" });
      const corner = base.rooms[otherRoom].corners[0];
      const to: Vec2 = [base.sketch[corner][0] + 0.1, base.sketch[corner][1]];
      const moved = roundTrip(next, (d) => cmd.moveCorner(d, corner, to));
      expect(moved.sketch[corner]).toEqual(to);
      expect(() => cmd.removeParameter(base, t)).toThrow(/in use/);
    });
  });
});

describe("a new survey", () => {
  const square = (x: number, y: number, s = 4): Vec2[] => [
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
    expect(solved(r.doc).vertices[r.corners[2]][0]).toBeCloseTo(4, 6);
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

  it("fills the collections a document may leave out, and leaves a full one as it is", () => {
    const full = cmd.newSurvey();
    expect(cmd.withDefaults(full)).toBe(full);
    const { constraints: _c, dimensions: _d, openings: _o, references: _r, ...bare } = full;
    expect(cmd.withDefaults(bare as Measurements)).toEqual(full);
  });

  it.each(EXAMPLES)("takes the default thickness in %s from the faces, not from a name", (name) => {
    const doc = example(name);
    const counts = new Map<string, number>();
    for (const f of Object.values(doc.faces)) if (f.kind === "interior" && f.thickness) counts.set(f.thickness, (counts.get(f.thickness) ?? 0) + 1);
    expect(cmd.defaultThickness(doc)).toBe([...counts].sort((a, b) => b[1] - a[1])[0][0]);
    expect(cmd.defaultThickness(cmd.newSurvey())).toBeNull();
  });
});
