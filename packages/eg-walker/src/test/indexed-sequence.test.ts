import { describe, expect, it } from "vitest";
import {
  IndexedSequence,
  type IndexedSequenceItem,
  type PrepareLanding,
} from "../engine/indexed-sequence";
import { createPrng, unindexed } from "./test-helpers";

interface SequenceModelItem extends IndexedSequenceItem<SequenceModelItem> {
  readonly id: string;
  prepare: number;
  effect: number;
}

const modelItem = (
  id: string,
  prepare: number,
  effect: number,
): SequenceModelItem => unindexed({ id, prepare, effect });

/** A copy of `item` that no sequence holds, for a second sequence. */
const detachedCopy = (item: SequenceModelItem): SequenceModelItem =>
  modelItem(item.id, item.prepare, item.effect);

const ids = (items: ReadonlyArray<SequenceModelItem>): string[] =>
  items.map((item) => item.id);

const prepareOf = (item: SequenceModelItem): number => item.prepare;
const effectOf = (item: SequenceModelItem): number => item.effect;

const visiblePositions = (
  items: ReadonlyArray<SequenceModelItem>,
  kind: "prepare" | "effect",
): number[] =>
  items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item[kind] === 1)
    .map(({ index }) => index);

describe("IndexedSequence", () => {
  it("locates sealed and read-only items across shifts and splits", () => {
    const makeItem = (index: number): SequenceModelItem => {
      const item = {
        id: String(index),
        prepare: 1,
        effect: 1,
        sequenceLeaf: null,
      };
      if (index % 3 === 0) {
        Object.defineProperty(item, "sequenceLeafOffset", { value: 0 });
      } else if (index % 3 === 1) {
        Object.defineProperty(item, "sequenceLeafOffset", {
          get: () => {
            throw new Error("accessor offset");
          },
          set: () => {
            throw new Error("read-only offset");
          },
        });
      }
      return Object.seal(item);
    };
    const initial = Array.from({ length: 31 }, (_, i) => makeItem(i));
    const sequence = new IndexedSequence(prepareOf, effectOf, initial);
    const tail = makeItem(31);
    sequence.push(tail);
    const inserted = [makeItem(32), makeItem(33)];
    sequence.insertMany(1, inserted);
    const range = Array.from({ length: 40 }, (_, i) => makeItem(i + 34));
    expect(() => sequence.insertMany(-1, range)).toThrow(/out of bounds/);
    expect(sequence.insertManyAfter(tail, range)).toBe(true);
    const expected = [
      initial[0]!,
      ...inserted,
      ...initial.slice(1),
      tail,
      ...range,
    ];
    expect(expected.map((item) => sequence.positionOf(item))).toEqual(
      expected.map((_, index) => index),
    );
    initial[1]!.effect = 0;
    sequence.updateItems([initial[1]!]);
    expect(sequence.effectIndexBeforePosition(expected.length)).toBe(
      expected.length - 1,
    );
  });

  it("reuses landing outputs at record and empty-sequence boundaries", () => {
    const item = modelItem("a", 1, 1);
    const sequence = new IndexedSequence(prepareOf, effectOf, [item]);
    const landing: PrepareLanding<SequenceModelItem> = {
      item: undefined,
      leaf: null,
      position: 0,
      leafOffset: 0,
      offsetInRecord: 0,
    };
    sequence.findPrepareLanding(0, false, landing);
    expect(landing.item).toBe(item);
    sequence.findPrepareLanding(1, true, landing);
    expect(landing).toMatchObject({ position: 1, item: undefined, leaf: null });
    expect(() => sequence.findPrepareLanding(1, false, landing)).toThrow(
      /out of bounds/,
    );

    sequence.findPrepareLanding(0, false, landing);
    const anchor = { item: landing.item, position: landing.position };
    sequence.clear();
    expect(sequence.findNextAnchorAfterItem(item, 0, anchor)).toBe(false);
    expect(anchor).toEqual({ item: undefined, position: -1 });
    sequence.findPrepareLanding(0, true, landing);
    expect(landing).toMatchObject({ position: 0, item: undefined, leaf: null });
    for (const i of [0, -1]) {
      expect(() => sequence.findPrepareLanding(i, false, landing)).toThrow(
        /out of bounds/,
      );
    }
  });

  it("maps prepare/effect indexes through the ranked B-tree sequence", () => {
    const items = [
      modelItem("a", 1, 1),
      modelItem("b", 0, 1),
      modelItem("c", 1, 0),
      modelItem("d", 1, 1),
    ];
    const sequence = new IndexedSequence(
      (item: (typeof items)[number]) => item.prepare,
      (item: (typeof items)[number]) => item.effect,
      items,
    );

    expect(sequence.prepareIndexToPosition(0, false)).toBe(0);
    expect(sequence.prepareIndexToPosition(1, false)).toBe(2);
    expect(sequence.nextPrepareVisiblePosition(1)).toBe(2);
    expect(sequence.effectIndexBeforePosition(3)).toBe(2);
    expect(sequence.prepareIndexAfter(items[0]!)).toBe(1);
    expect(sequence.prepareIndexAfter(items[1]!)).toBe(1);
    expect(sequence.prepareIndexAfter(items[2]!)).toBe(2);
    expect(sequence.prepareIndexAfter(modelItem("missing", 1, 1))).toBe(-1);

    items[1]!.prepare = 1;
    items[2]!.effect = 1;
    sequence.updateItem(items[1]!);
    sequence.updateItem(items[2]!);

    expect(sequence.prepareIndexToPosition(1, false)).toBe(1);
    expect(sequence.effectIndexBeforePosition(4)).toBe(4);
    expect(sequence.prepareIndexAfter(items[1]!)).toBe(2);
  });

  it("distinguishes visible code-unit lookups from insertion boundaries across hidden gaps", () => {
    const item = unindexed({
      id: "a-hidden-b-visible-c",
      visibleOffsets: [0, 2],
      length: 3,
    });
    const sequence = new IndexedSequence(
      (candidate: typeof item) => candidate.visibleOffsets.length,
      (candidate: typeof item) => candidate.length,
      [item],
      undefined,
      false,
      (candidate, visibleOffset, kind) =>
        kind === "prepare"
          ? candidate.visibleOffsets[visibleOffset]!
          : visibleOffset,
    );

    expect(sequence.prepareIndexToPositionAndOffset(0, false)).toEqual({
      position: 0,
      offsetInRecord: 0,
    });
    expect(sequence.prepareIndexToPositionAndOffset(1, false)).toEqual({
      position: 0,
      offsetInRecord: 2,
    });
    expect(sequence.prepareBoundaryToPositionAndOffset(0)).toEqual({
      position: 0,
      offsetInRecord: 0,
    });
    expect(sequence.prepareBoundaryToPositionAndOffset(1)).toEqual({
      position: 0,
      offsetInRecord: 1,
    });
    expect(sequence.prepareBoundaryToPositionAndOffset(2)).toEqual({
      position: 0,
      offsetInRecord: 3,
    });
    expect(() => sequence.prepareBoundaryToPositionAndOffset(3)).toThrow(
      /out of bounds/,
    );
  });

  it("indexes zero-width delete anchors independently of prepare visibility", () => {
    const items = [
      unindexed({ id: "retreated", state: 0, effect: 1 }),
      unindexed({ id: "deleted", state: 2, effect: 0 }),
      unindexed({ id: "visible", state: 1, effect: 1 }),
    ];
    const sequence = new IndexedSequence(
      (item: (typeof items)[number]) => (item.state === 1 ? 1 : 0),
      (item: (typeof items)[number]) => item.effect,
      items,
      (item) => (item.state === 0 ? 0 : 1),
    );

    expect(sequence.nextPrepareVisiblePosition(0)).toBe(2);
    expect(sequence.nextPrepareAnchorPosition(0)).toBe(1);
    expect(sequence.nextPrepareAnchorPosition(2)).toBe(2);

    items[1]!.state = 0;
    sequence.updateItem(items[1]!);
    expect(sequence.nextPrepareAnchorPosition(0)).toBe(2);
  });

  it("distinguishes out-of-range lookups from structural errors via tryPrepareIndexToPositionAndOffset", () => {
    const items = [
      modelItem("a", 1, 1),
      modelItem("b", 0, 1),
      modelItem("c", 1, 0),
    ];
    const sequence = new IndexedSequence(
      (item: (typeof items)[number]) => item.prepare,
      (item: (typeof items)[number]) => item.effect,
      items,
    );

    // Within range: prepare-index 1 lands at the second prepare-visible
    // record (position 2, which is item "c") with no record offset.
    expect(sequence.tryPrepareIndexToPositionAndOffset(1, false)).toEqual({
      position: 2,
      offsetInRecord: 0,
    });

    // Past the prepare-visible weight sum and negative indexes return
    // `undefined` instead of throwing, so callers can distinguish the
    // expected end-of-text condition from real bugs without a
    // catch-all try/catch.
    expect(
      sequence.tryPrepareIndexToPositionAndOffset(2, false),
    ).toBeUndefined();
    expect(
      sequence.tryPrepareIndexToPositionAndOffset(-1, false),
    ).toBeUndefined();

    // The throwing variant still raises on the same inputs so structural
    // bugs (aggregate corruption etc.) propagate as before.
    expect(() => sequence.prepareIndexToPositionAndOffset(2, false)).toThrow(
      /out of bounds/,
    );
  });

  it("drops stale item locations when resetting from records", () => {
    const original = modelItem("old", 1, 1);
    const replacement = modelItem("new", 1, 1);
    const sequence = new IndexedSequence(
      (item: SequenceModelItem) => item.prepare,
      (item: SequenceModelItem) => item.effect,
      [original],
    );

    sequence.resetFromRecords([replacement]);
    original.prepare = 0;
    sequence.updateItem(original);

    expect(sequence.positionOf(original)).toBe(-1);
    expect(sequence.positionOf(replacement)).toBe(0);
    expect(sequence.prepareIndexToPosition(0, false)).toBe(0);
  });

  it("keeps ranked B-tree indexes correct across leaf and internal splits", () => {
    const items = Array.from({ length: 2_200 }, (_, index) =>
      modelItem(
        `item-${index}`,
        index % 3 === 0 ? 0 : 1,
        index % 5 === 0 ? 0 : 1,
      ),
    );
    const sequence = new IndexedSequence(
      (item: (typeof items)[number]) => item.prepare,
      (item: (typeof items)[number]) => item.effect,
    );

    for (const item of items) {
      sequence.push(item);
    }

    const expectedPreparePositions = items
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => item.prepare === 1)
      .map(({ index }) => index);
    const expectedEffectBefore1_700 = items
      .slice(0, 1_700)
      .filter((item) => item.effect === 1).length;

    expect(sequence.length).toBe(items.length);
    expect(sequence.at(1_799)).toBe(items[1_799]);
    expect(sequence.positionOf(items[1_799]!)).toBe(1_799);
    expect(sequence.prepareIndexToPosition(40, false)).toBe(
      expectedPreparePositions[40],
    );
    expect(sequence.effectIndexBeforePosition(1_700)).toBe(
      expectedEffectBefore1_700,
    );

    items[1_500]!.prepare = 1;
    items[1_500]!.effect = 1;
    sequence.updateItem(items[1_500]!);

    expect(sequence.nextPrepareVisiblePosition(1_499)).toBe(1_499);
    expect(sequence.positionOf(items[2_000]!)).toBe(2_000);
  });

  it("compares resident item order in constant time across leaf splits", () => {
    const sequence = new IndexedSequence<SequenceModelItem>(
      (item) => item.prepare,
      (item) => item.effect,
      [],
      undefined,
      true,
    );
    const oracle: SequenceModelItem[] = [];

    for (let index = 0; index < 2_000; index++) {
      const value = modelItem(`ordered-${index}`, 1, 1);
      const position = (index * 17) % (oracle.length + 1);
      sequence.insert(position, value);
      oracle.splice(position, 0, value);
    }

    const operationsBefore = sequence.getStructuralOperationCount();
    for (let index = 1; index < oracle.length; index++) {
      expect(sequence.compareOrder(oracle[index - 1]!, oracle[index]!)).toBe(
        -1,
      );
      expect(sequence.compareOrder(oracle[index]!, oracle[index - 1]!)).toBe(1);
    }
    expect(sequence.compareOrder(oracle[500]!, oracle[500]!)).toBe(0);
    expect(sequence.getStructuralOperationCount()).toBe(operationsBefore);

    const restored = [...oracle].reverse();
    sequence.resetFromRecords(restored);
    expect(sequence.compareOrder(restored[0]!, restored.at(-1)!)).toBe(-1);
    expect(() =>
      sequence.compareOrder(restored[0]!, modelItem("missing", 1, 1)),
    ).toThrow(/unavailable/);

    const copies = restored.map(detachedCopy);
    const untracked = new IndexedSequence(
      (item: SequenceModelItem) => item.prepare,
      (item: SequenceModelItem) => item.effect,
      copies,
    );
    expect(() => untracked.compareOrder(copies[0]!, copies[1]!)).toThrow(
      /tracking is disabled/,
    );
  });

  it("bulk-builds the same ranked indexes as incremental insertion", () => {
    // An item belongs to one sequence, so each sequence holds its own copy.
    const items = Array.from({ length: 5_000 }, (_, index) =>
      modelItem(
        `bulk-built-${index}`,
        index % 4 === 0 ? 0 : 1,
        index % 7 === 0 ? 0 : 1,
      ),
    );
    const copies = items.map(detachedCopy);
    const prepareWeight = (item: SequenceModelItem): number => item.prepare;
    const effectWeight = (item: SequenceModelItem): number => item.effect;
    const bulk = IndexedSequence.fromRecords(
      items,
      prepareWeight,
      effectWeight,
    );
    const incremental = new IndexedSequence(prepareWeight, effectWeight);

    for (const item of copies) {
      incremental.push(item);
    }

    for (const index of [0, 63, 64, 511, 2_047, 4_999]) {
      expect(bulk.at(index)).toBe(items[index]);
      expect(incremental.at(index)).toBe(copies[index]);
      expect(bulk.positionOf(items[index]!)).toBe(
        incremental.positionOf(copies[index]!),
      );
    }
    for (const prepareIndex of [0, 128, 1_024, 3_000]) {
      expect(bulk.prepareIndexToPosition(prepareIndex, false)).toBe(
        incremental.prepareIndexToPosition(prepareIndex, false),
      );
    }
    for (const position of [0, 65, 1_700, 5_000]) {
      expect(bulk.effectIndexBeforePosition(position)).toBe(
        incremental.effectIndexBeforePosition(position),
      );
    }

    const inserted = modelItem("after-bulk-insert", 1, 1);
    bulk.insert(2_500, inserted);
    incremental.insert(2_500, detachedCopy(inserted));
    for (const updated of [items[2_600]!, copies[2_600]!]) {
      updated.prepare = 1;
      updated.effect = 0;
    }
    bulk.updateItem(items[2_600]!);
    incremental.updateItem(copies[2_600]!);

    expect(ids(bulk.toArray())).toEqual(ids(incremental.toArray()));
    expect(bulk.positionOf(inserted)).toBe(2_500);
    expect(bulk.prepareIndexToPosition(1_900, false)).toBe(
      incremental.prepareIndexToPosition(1_900, false),
    );
    expect(bulk.effectIndexBeforePosition(3_000)).toBe(
      incremental.effectIndexBeforePosition(3_000),
    );
  });

  it("inserts a contiguous run with one ranked-tree lookup", () => {
    const initial = Array.from({ length: 63 }, (_, index) =>
      modelItem(
        `initial-${index}`,
        index % 3 === 0 ? 0 : 1,
        index % 5 === 0 ? 0 : 1,
      ),
    );
    const inserted = Array.from({ length: 3 }, (_, index) =>
      modelItem(`inserted-${index}`, 1, index % 2),
    );
    const scalarInserted = inserted.map(detachedCopy);
    const bulk = new IndexedSequence(
      (item: SequenceModelItem) => item.prepare,
      (item: SequenceModelItem) => item.effect,
      initial,
    );
    const scalar = new IndexedSequence(
      (item: SequenceModelItem) => item.prepare,
      (item: SequenceModelItem) => item.effect,
      initial.map(detachedCopy),
    );

    bulk.insertMany(31, inserted);
    for (const [offset, item] of scalarInserted.entries()) {
      scalar.insert(31 + offset, item);
    }

    expect(ids(bulk.toArray())).toEqual(ids(scalar.toArray()));
    for (const [index, item] of inserted.entries()) {
      expect(bulk.positionOf(item)).toBe(
        scalar.positionOf(scalarInserted[index]!),
      );
    }
    expect(bulk.prepareLength).toBe(scalar.prepareLength);
    expect(bulk.effectIndexBeforePosition(50)).toBe(
      scalar.effectIndexBeforePosition(50),
    );
    expect(bulk.getStructuralOperationCount()).toBeLessThan(
      scalar.getStructuralOperationCount(),
    );
  });

  it("matches an array model across deterministic B-tree inserts and updates", () => {
    const random = createPrng(13_337);
    const model: SequenceModelItem[] = [];
    const sequence = new IndexedSequence<SequenceModelItem>(
      (item) => item.prepare,
      (item) => item.effect,
    );

    for (let step = 0; step < 1_000; step++) {
      const item = modelItem(
        `item-${step}`,
        random() < 0.7 ? 1 : 0,
        random() < 0.8 ? 1 : 0,
      );
      const index = Math.floor(random() * (model.length + 1));
      model.splice(index, 0, item);
      sequence.insert(index, item);

      if (step % 5 === 0 && model.length > 0) {
        const updateIndex = Math.floor(random() * model.length);
        const updated = model[updateIndex]!;
        updated.prepare = updated.prepare === 1 ? 0 : 1;
        updated.effect = updated.effect === 1 ? 0 : 1;
        sequence.updateItem(updated);
      }

      const probeIndex = Math.floor(random() * model.length);
      const probed = model[probeIndex]!;
      expect(sequence.at(probeIndex)).toBe(probed);
      expect(sequence.positionOf(probed)).toBe(probeIndex);

      const preparePositions = visiblePositions(model, "prepare");
      if (preparePositions.length > 0) {
        const prepareIndex = Math.floor(random() * preparePositions.length);
        expect(sequence.prepareIndexToPosition(prepareIndex, false)).toBe(
          preparePositions[prepareIndex],
        );
      }

      const effectProbe = Math.floor(random() * (model.length + 1));
      expect(sequence.effectIndexBeforePosition(effectProbe)).toBe(
        model.slice(0, effectProbe).filter((item) => item.effect === 1).length,
      );
    }

    expect(sequence.toArray()).toEqual(model);
  });

  it("covers ranked B-tree boundary behavior and bulk weight refresh", () => {
    const items = [modelItem("a", 1, 0), modelItem("b", 0, 1)];
    const sequence = new IndexedSequence(
      (item: (typeof items)[number]) => item.prepare,
      (item: (typeof items)[number]) => item.effect,
      items,
    );

    expect(sequence.at(-1)).toBeUndefined();
    expect(sequence.at(2)).toBeUndefined();
    expect(sequence.slice(1)).toEqual([items[1]]);
    expect(sequence.indexOf((item) => item.id === "b")).toBe(1);
    expect(sequence.indexOf((item) => item.id === "missing")).toBe(-1);
    expect(sequence.positionOf(modelItem("external", 1, 1))).toBe(-1);
    expect(sequence.nextPrepareVisiblePosition(-1)).toBeNull();
    expect(sequence.nextPrepareVisiblePosition(3)).toBeNull();
    expect(sequence.prepareIndexToPosition(1, true)).toBe(2);
    expect(() => sequence.prepareIndexToPosition(-1, false)).toThrow(
      "Index -1 out of bounds",
    );
    expect(() => sequence.prepareIndexToPosition(1, false)).toThrow(
      "Index 1 out of bounds",
    );
    expect(() => sequence.insert(-1, items[0]!)).toThrow(
      "Insert index -1 out of bounds",
    );

    items[0]!.prepare = 0;
    items[0]!.effect = 1;
    items[1]!.prepare = 1;
    items[1]!.effect = 0;
    sequence.updateWeights();

    expect(sequence.prepareIndexToPosition(0, false)).toBe(1);
    expect(sequence.effectIndexBeforePosition(2)).toBe(1);

    sequence.clear();
    expect(sequence.length).toBe(0);
    expect(sequence.toArray()).toEqual([]);
    expect(sequence.indexOf(() => true)).toBe(-1);
    expect(sequence.effectIndexBeforePosition(10)).toBe(0);
    expect(sequence.prepareIndexToPosition(0, true)).toBe(0);
    expect(() => sequence.prepareIndexToPosition(0, false)).toThrow(
      "Index 0 out of bounds",
    );
    expect(() => sequence.insert(1, items[0]!)).toThrow(
      "Insert index 1 out of bounds",
    );
    expect(() => sequence.updateItem(items[0]!)).not.toThrow();
  });

  it("refreshes ranked B-tree weights across internal nodes", () => {
    const items = Array.from({ length: 140 }, (_, index) =>
      modelItem(`bulk-${index}`, 1, 1),
    );
    const sequence = new IndexedSequence(
      (item: (typeof items)[number]) => item.prepare,
      (item: (typeof items)[number]) => item.effect,
      items,
    );

    items.forEach((item, index) => {
      item.prepare = index === 139 ? 1 : 0;
      item.effect = index === 0 ? 1 : 0;
    });
    sequence.updateWeights();

    expect(sequence.prepareIndexToPosition(0, false)).toBe(139);
    expect(sequence.effectIndexBeforePosition(140)).toBe(1);
  });

  it("holds an item in at most one live sequence", () => {
    // Arrange
    const shared = modelItem("shared", 1, 1);
    const otherItem = modelItem("other", 1, 1);
    const owner = new IndexedSequence(prepareOf, effectOf, [shared]);
    const other = new IndexedSequence(
      prepareOf,
      effectOf,
      [otherItem],
      undefined,
      true,
    );

    // Act
    const attempts = [
      () => other.insert(0, shared),
      () => other.insertMany(0, [shared]),
      () => other.insertAfter(otherItem, shared),
      () => other.updateAndInsertAfter(otherItem, shared),
      () => new IndexedSequence(prepareOf, effectOf, [shared]),
      () => owner.insert(1, shared),
    ];

    // Assert
    for (const attempt of attempts) {
      expect(attempt).toThrow(/already belongs to a sequence/);
    }
    expect(ids(owner.toArray())).toEqual(["shared"]);
    expect(ids(other.toArray())).toEqual(["other"]);
    expect(other.positionOf(shared)).toBe(-1);
    expect(owner.positionOf(shared)).toBe(0);
  });

  it("releases its items when cleared", () => {
    // Arrange
    const item = modelItem("moved", 1, 1);
    const first = new IndexedSequence(prepareOf, effectOf, [item]);
    const second = new IndexedSequence(prepareOf, effectOf);

    // Act
    first.clear();
    second.insert(0, item);

    // Assert
    expect(first.positionOf(item)).toBe(-1);
    expect(second.positionOf(item)).toBe(0);
    expect(second.prepareLength).toBe(1);
  });

  it("stays empty and usable after rejecting its first item", () => {
    // Arrange
    const held = modelItem("held", 1, 1);
    const holder = new IndexedSequence(prepareOf, effectOf, [held]);
    const empty = new IndexedSequence(prepareOf, effectOf);
    const fresh = modelItem("fresh", 1, 1);

    // Act
    const rejectedInsert = () => empty.insert(0, held);
    const rejectedInsertMany = () => empty.insertMany(0, [held]);

    // Assert
    expect(rejectedInsert).toThrow(/already belongs to a sequence/);
    expect(rejectedInsertMany).toThrow(/already belongs to a sequence/);
    expect(empty.length).toBe(0);
    expect(empty.toArray()).toEqual([]);
    expect(holder.positionOf(held)).toBe(0);
    empty.insert(0, fresh);
    expect(empty.positionOf(fresh)).toBe(0);
  });
});
