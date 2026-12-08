import { describe, expect, it } from "vitest";
import * as cmd from "../src/commands.js";
import { History } from "../src/history.js";
import { schemaErrors } from "../src/schema.js";
import { rectangleInferred } from "../src/snap.js";
import type { Constraint, Measurements, Vec2 } from "../src/types.js";
import { EXAMPLES, checked, example, solved, valid } from "./fixture.js";

const floor = cmd.floorOf;

/** A new home with one 4 m by 3 m rectangle of walls, as the rectangle tool draws it. */
function rectangleHome(): Measurements {
  const home = cmd.newHome();
  const pts: Vec2[] = [[0, 0], [4, 0], [4, -3], [0, -3]];
  return cmd.addPath(home, {}, pts.map((at, i) => (i === 0 ? { node: home.origin, at } : { at })), { closed: true, inferred: rectangleInferred() }).doc;
}

function namedHome(): { doc: Measurements; room: string } {
  const doc = rectangleHome();
  const loop = checked(doc).unnamed_loops[0];
  const r = cmd.addRoom(doc, loop.nodes, { name: "Room 1" });
  return { doc: r.doc, room: r.id };
}

/** Each step is valid, and undo walks back to the start and redo forward to the end. */
function replay(start: Measurements, steps: ((d: Measurements) => Measurements)[]): Measurements {
  const h = new History(start);
  const seen = [start];
  for (const s of steps) seen.push(h.push(valid(s(h.current))));
  for (let i = seen.length - 2; i >= 0; i--) expect(h.undo()).toEqual(seen[i]);
  expect(h.canUndo).toBe(false);
  for (let i = 1; i < seen.length; i++) expect(h.redo()).toEqual(seen[i]);
  return h.current;
}

describe("a new home", () => {
  it("is a valid document with its origin at [0, 0] once it has a wall", () => {
    const doc = rectangleHome();
    valid(doc);
    expect(floor(doc).nodes[doc.origin].at).toEqual([0, 0]);
    expect(Object.keys(floor(doc).walls)).toHaveLength(4);
    expect(new Set(Object.values(floor(doc).walls).map((w) => w.thickness)).size).toBe(1);
    expect(doc.constraints!.every((c) => doc.sources[c.source].kind === "sketch")).toBe(true);
  });

  it("names a room from the loop check() lists", () => {
    const doc = rectangleHome();
    expect(checked(doc).unnamed_loops).toHaveLength(1);
    const { doc: named, room } = namedHome();
    valid(named);
    expect(floor(named).rooms[room].nodes).toHaveLength(4);
    expect(checked(named).unnamed_loops).toHaveLength(0);
    expect(solved(named).floors[cmd.floorId(named)].rooms[room].area).toBeCloseTo(3.9 * 2.9, 1);
  });

  it("takes a corner-to-corner dimension that the solve holds", () => {
    const { doc, room } = namedHome();
    const [a, b] = floor(doc).rooms[room].nodes;
    const source = cmd.tapeSourceFor(doc, new Date("2026-12-08"));
    const r = cmd.addDimension(doc, { from: { room, node: a }, to: { room, node: b }, value: 3.85, source });
    valid(r.doc);
    expect(r.doc.sources[source].kind).toBe("tape");
    const plan = solved(r.doc);
    expect(Math.abs(plan.dimensions[r.id].residual)).toBeLessThan(1e-3);
  });

  it("splits a wall a new wall ends on and holds the halves collinear", () => {
    const { doc } = namedHome();
    const f = floor(doc);
    const [wall, w] = Object.entries(f.walls)[0];
    const [pa, pb] = w.nodes.map((n) => f.nodes[n].at);
    const on: Vec2 = [(pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2];
    const r = cmd.addPath(doc, {}, [{ at: on }, { at: [on[0], on[1] - 1] }]);
    valid(r.doc);
    const g = floor(r.doc);
    expect(Object.keys(g.walls)).toHaveLength(6);
    const split = r.nodes[0];
    const halves = cmd.wallsAt(g, split).filter((x) => x !== r.walls[0]);
    expect(halves).toContain(wall);
    expect(halves).toHaveLength(2);
    expect(g.walls[halves[0]].thickness).toBe(g.walls[halves[1]].thickness);
    const c = r.doc.constraints!.find((x) => x.kind === "collinear" && halves.every((h) => x.walls.includes(h)));
    expect(c && r.doc.sources[c.source].kind).toBe("sketch");
    expect(Object.values(g.rooms)[0].nodes).toContain(split);
  });

  it("merges a split back when its node is deleted", () => {
    const { doc } = namedHome();
    const before = Object.keys(floor(doc).walls).length;
    const r = cmd.splitWall(doc, Object.keys(floor(doc).walls)[0], [2, 0]);
    expect(Object.keys(floor(r.doc).walls)).toHaveLength(before + 1);
    const merged = valid(cmd.deleteNode(r.doc, r.node));
    expect(Object.keys(floor(merged).walls)).toHaveLength(before);
  });

  it("refuses a duplicate constraint, as validate() does", () => {
    const { doc } = namedHome();
    const wall = Object.keys(floor(doc).walls)[0];
    const c: Constraint = { kind: "vertical", wall, source: cmd.ensureSource(structuredClone(doc), "site") };
    const d = structuredClone(doc);
    cmd.ensureSource(d, "site");
    expect(() => cmd.addConstraint(d, c)).toThrow(cmd.CommandError);
    expect(() => cmd.addConstraint(d, c, "candidates")).not.toThrow();
  });

  it("undoes and redoes every command", () => {
    const { doc, room } = namedHome();
    const walls = () => Object.keys(floor(doc).walls);
    const nodes = floor(doc).rooms[room].nodes;
    let dim = "";
    let opening = "";
    replay(doc, [
      (d) => cmd.updateRoom(d, room, { name: "Front room", area_id: "front_room" }),
      (d) => {
        const r = cmd.addDimension(d, { from: { room, node: nodes[0] }, to: { room, node: nodes[1] }, value: 3.9, source: cmd.tapeSourceFor(d, new Date()) });
        dim = r.id;
        return r.doc;
      },
      (d) => cmd.updateDimension(d, dim, { value: 3.88 }),
      (d) => {
        const o = { wall: walls()[0], kind: "door" as const, from: { room, node: nodes[0] }, offset: { value: 0.5, source: "sketch" }, width: { value: 0.8, source: "sketch" }, leaves: 1 as const, motion: "hinged" as const, into: room, hinge: nodes[0] };
        const r = cmd.addOpening(d, o);
        opening = r.id;
        return r.doc;
      },
      (d) => cmd.updateOpening(d, opening, { height: { value: 2.0, source: cmd.tapeSourceFor(d, new Date()) } }),
      (d) => cmd.readOpeningField(d, opening, "width", 0.82, cmd.tapeSourceFor(d, new Date())),
      (d) => cmd.addParameter(d, "angle", { unit: "deg", initial: 10 }).doc,
      (d) => cmd.updateWall(d, walls()[1], { beyond: "outside" }),
      (d) => cmd.addConstraint(d, { kind: "collinear", walls: [walls()[0], walls()[2]], source: cmd.ensureSource(d, "site") }, "candidates"),
      (d) => cmd.moveConstraint(d, "candidates", 0),
      (d) => cmd.removeConstraint(d, "constraints", d.constraints!.length - 1),
      (d) => cmd.setHome(d, { name: "Test home", complete_sigma: 0.03 }),
      (d) => cmd.moveNode(d, nodes[2], [4.1, -3.1]).doc,
      (d) => cmd.deleteOpening(d, opening),
      (d) => cmd.deleteDimension(d, dim),
      (d) => cmd.deleteRoom(d, room),
      (d) => cmd.deleteWall(d, walls()[3]),
    ]);
  });

  it("moves the origin by translating the rest of the sketch", () => {
    const doc = rectangleHome();
    const other = Object.keys(floor(doc).nodes).find((n) => n !== doc.origin)!;
    const before = floor(doc).nodes[other].at;
    const r = cmd.moveNode(doc, doc.origin, [1, 1]);
    valid(r.doc);
    expect(floor(r.doc).nodes[r.doc.origin].at).toEqual([0, 0]);
    expect(floor(r.doc).nodes[other].at).toEqual([before[0] - 1, before[1] - 1]);
    expect(r.shift).toEqual([-1, -1]);
  });

  it("keeps image sources in the format: pixels, picks and segments", () => {
    const { doc, room } = namedHome();
    const f = floor(doc);
    const wall = Object.keys(f.walls)[0];
    const node = f.rooms[room].nodes[0];
    const transform = { rotation_deg: 0, scale: 0.01, offset: [0, 0] as Vec2 };
    let id = "";
    replay(doc, [
      (d) => {
        const r = cmd.addImageSource(d, { kind: "plan_image", image: "references/plan.png", sigma: 0.1, transform, date: "2026-12-08" });
        id = r.id;
        return r.doc;
      },
      (d) => cmd.addPick(d, id, { at: { room, node }, px: [5, 5] }),
      (d) => cmd.addPick(d, id, { at: { node }, px: [0, 0] }),
      (d) => cmd.addSegment(d, id, { face: { room, wall }, a: [10, 5], b: [390, 5] }),
      (d) => cmd.setTransform(d, id, { ...transform, scale: 0.0102 }),
      (d) => cmd.removeImageItem(d, id, "segments", 0),
    ]);
  });
});

describe.each(EXAMPLES)("on %s", (name) => {
  const doc = example(name);
  const f = floor(doc);
  const room = Object.keys(f.rooms)[0];

  it("loads as valid", () => {
    valid(doc);
  });

  it("refuses each existing constraint added again", () => {
    for (const c of doc.constraints ?? []) {
      expect(cmd.constraintConflict(doc.constraints!, c)).not.toBeNull();
      expect(() => cmd.addConstraint(doc, c)).toThrow(cmd.CommandError);
    }
  });

  it("splits a wall, dimensions a room, adds a door, and stays valid through undo", () => {
    const wall = Object.entries(f.walls).find(([, w]) => w.kind !== "virtual")?.[0] ?? Object.keys(f.walls)[0];
    const [pa, pb] = f.walls[wall].nodes.map((n) => solved(doc).floors[cmd.floorId(doc)].nodes[n].at);
    const nodes = room ? f.rooms[room].nodes : [];
    let split = "";
    replay(doc, [
      (d) => {
        const r = cmd.splitWall(d, wall, [(pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2]);
        split = r.node;
        return r.doc;
      },
      (d) => (room ? cmd.addDimension(d, { from: { room, node: nodes[0] }, to: { room, node: nodes[2] }, value: 1, sigma: 5, source: cmd.tapeSourceFor(d, new Date()) }).doc : d),
      (d) => cmd.deleteNode(d, split),
    ]);
  });

  it("deletes every node and wall without leaving a dangling reference", () => {
    for (const n of Object.keys(f.nodes)) {
      if (n === doc.origin) continue;
      const d = cmd.deleteNode(doc, n);
      expect(schemaErrors(d)).toEqual([]);
      expect(() => solved(d)).not.toThrow();
    }
  });
});

