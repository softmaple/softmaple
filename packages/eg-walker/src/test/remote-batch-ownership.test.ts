import { describe, expect, it } from "vitest";

import { OPERATION_TYPE } from "../constants/operation-types";
import { EgWalkerReplica } from "../core/replica";
import type { GraphEvent } from "../types";

const insertEvent = (
  id: string,
  parents: ReadonlyArray<string>,
  index: number,
  text: string,
): GraphEvent => ({
  id,
  parentVersion: new Set(parents),
  operation: { type: OPERATION_TYPE.INSERT, index, text },
  timestamp: Number(id.split(":").at(-1) ?? 0),
});

const mutateCallerOwnedEvent = (event: GraphEvent): void => {
  (event.parentVersion as Set<string>).add("mutated:parent");
  if (event.operation.type === OPERATION_TYPE.INSERT) {
    (event.operation as { text: string }).text = "MUTATED";
    (event.operation as { index: number }).index = 999;
  } else {
    (event.operation as { length: number }).length = 999;
    (event.operation as { index: number }).index = 999;
  }
  (event as { timestamp: number }).timestamp = -1;
};

describe("EgWalkerReplica.applyRemoteEvents ownership", () => {
  it("detaches concurrent topo-ready batches from caller-owned objects", () => {
    const root = insertEvent("root:0", [], 0, "r");
    const left = insertEvent("alice:0", [root.id], 1, "a");
    const right = insertEvent("bob:0", [root.id], 1, "b");
    const replica = new EgWalkerReplica("receiver");

    // Concurrent siblings are not a single linear chain, so the receive path
    // uses prepareKnownNewBatch when the batch is already topological.
    replica.applyRemoteEvents([root, left, right]);
    const before = {
      text: replica.getText(),
      graph: replica.exportEventGraph(),
      serialized: replica.serialize(),
    };

    mutateCallerOwnedEvent(root);
    mutateCallerOwnedEvent(left);
    mutateCallerOwnedEvent(right);

    expect(replica.getText()).toBe(before.text);
    expect(replica.exportEventGraph()).toEqual(before.graph);
    expect(replica.serialize()).toEqual(before.serialized);
    expect(replica.exportEventGraph()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: root.id,
          parentVersion: new Set(),
          operation: { type: OPERATION_TYPE.INSERT, index: 0, text: "r" },
        }),
        expect.objectContaining({
          id: left.id,
          parentVersion: new Set([root.id]),
          operation: { type: OPERATION_TYPE.INSERT, index: 1, text: "a" },
        }),
        expect.objectContaining({
          id: right.id,
          parentVersion: new Set([root.id]),
          operation: { type: OPERATION_TYPE.INSERT, index: 1, text: "b" },
        }),
      ]),
    );

    // A later remote edit still integrates against the stored history.
    replica.applyRemoteEvent(
      insertEvent("carol:0", [left.id, right.id], 3, "c"),
    );
    expect(replica.getText()).toHaveLength(4);
  });

  it("detaches ordered linear batches from caller-owned objects", () => {
    const events = Array.from({ length: 64 }, (_, index) =>
      insertEvent(
        `linear:${index}`,
        index === 0 ? [] : [`linear:${index - 1}`],
        index,
        "x",
      ),
    );
    const replica = new EgWalkerReplica("receiver");

    replica.applyRemoteEvents(events);
    const expectedText = "x".repeat(events.length);
    expect(replica.getText()).toBe(expectedText);

    for (const event of events) {
      mutateCallerOwnedEvent(event);
    }

    expect(replica.getText()).toBe(expectedText);
    expect(replica.exportEventGraph()[0]).toMatchObject({
      parentVersion: new Set(),
      operation: { text: "x", index: 0 },
    });
    expect(replica.exportEventGraph().at(-1)).toMatchObject({
      parentVersion: new Set([`linear:${events.length - 2}`]),
      operation: { text: "x", index: events.length - 1 },
    });
  });

  it("keeps stored parents when caller mutates a shared parent Set before a second apply", () => {
    const parents = new Set<string>();
    const first = {
      id: "shared:0",
      parentVersion: parents,
      operation: { type: OPERATION_TYPE.INSERT, index: 0, text: "a" },
      timestamp: 0,
    } satisfies GraphEvent;
    const replica = new EgWalkerReplica("receiver");
    replica.applyRemoteEvents([first]);

    parents.add("ghost:0");
    const second = {
      id: "shared:1",
      parentVersion: new Set(["shared:0"]),
      operation: { type: OPERATION_TYPE.INSERT, index: 1, text: "b" },
      timestamp: 1,
    } satisfies GraphEvent;
    replica.applyRemoteEvents([second]);

    expect(replica.getText()).toBe("ab");
    expect(replica.exportEventGraph()[0]?.parentVersion).toEqual(new Set());
    expect(replica.exportEventGraph()[1]?.parentVersion).toEqual(
      new Set(["shared:0"]),
    );
  });

  it("detaches a warm retained-engine linear chain from caller-owned objects", () => {
    const replica = new EgWalkerReplica("receiver");
    const roots = [
      insertEvent("a:0", [], 0, "a"),
      insertEvent("b:0", [], 0, "b"),
    ];
    // Concurrent roots leave a retained engine so the follow-up chain stays
    // on tryApplyWarmBatch instead of applyClosedLinearBatch.
    replica.applyRemoteEvents(roots);
    const beforeChain = replica.getReplayStats();

    const chain = Array.from({ length: 8 }, (_, index) =>
      insertEvent(
        `c:${index}`,
        [index === 0 ? "a:0" : `c:${index - 1}`],
        index + 1,
        "c",
      ),
    );
    replica.applyRemoteEvents(chain);
    expect(replica.getReplayStats()).toMatchObject({
      fullReplays: beforeChain.fullReplays,
      partialReplays: beforeChain.partialReplays,
      incrementalApplies: beforeChain.incrementalApplies + chain.length,
    });

    const before = {
      text: replica.getText(),
      graph: replica.exportEventGraph(),
      serialized: replica.serialize(),
    };
    for (const event of [...roots, ...chain]) {
      mutateCallerOwnedEvent(event);
    }

    expect(replica.getText()).toBe(before.text);
    expect(replica.exportEventGraph()).toEqual(before.graph);
    expect(replica.serialize()).toEqual(before.serialized);
    expect(replica.exportEventGraph().at(-1)).toMatchObject({
      parentVersion: new Set([`c:${chain.length - 2}`]),
      operation: { text: "c", index: chain.length },
    });
  });

  it("detaches events that share one operation object and parent Set", () => {
    const firstParents = new Set<string>();
    const first = {
      id: "share:0",
      parentVersion: firstParents,
      operation: { type: OPERATION_TYPE.INSERT, index: 0, text: "a" },
      timestamp: 0,
    } satisfies GraphEvent;
    // Intentionally alias the same mutable operation across two concurrent
    // children after the root is installed.
    const sharedOperation = {
      type: OPERATION_TYPE.INSERT,
      index: 1,
      text: "b",
    };
    const leftParents = new Set(["share:0"]);
    const rightParents = new Set(["share:0"]);
    const left = {
      id: "share:1",
      parentVersion: leftParents,
      operation: sharedOperation,
      timestamp: 1,
    } satisfies GraphEvent;
    const right = {
      id: "share:2",
      parentVersion: rightParents,
      operation: sharedOperation,
      timestamp: 2,
    } satisfies GraphEvent;

    const replica = new EgWalkerReplica("receiver");
    replica.applyRemoteEvents([first]);
    replica.applyRemoteEvents([left, right]);

    sharedOperation.text = "MUTATED";
    sharedOperation.index = 999;
    leftParents.add("ghost:0");
    rightParents.add("ghost:1");
    firstParents.add("ghost:2");

    expect(replica.getText()).toHaveLength(3);
    expect(replica.exportEventGraph()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "share:1",
          parentVersion: new Set(["share:0"]),
          operation: { type: OPERATION_TYPE.INSERT, index: 1, text: "b" },
        }),
        expect.objectContaining({
          id: "share:2",
          parentVersion: new Set(["share:0"]),
          operation: { type: OPERATION_TYPE.INSERT, index: 1, text: "b" },
        }),
      ]),
    );
  });

  it("does not retain failed topo-ready batch objects across rollback and retry", () => {
    const root = insertEvent("root:0", [], 0, "r");
    const valid = insertEvent("alice:0", [root.id], 1, "a");
    const invalid = insertEvent("alice:1", [valid.id], 99, "!");
    const replica = new EgWalkerReplica("receiver");
    replica.applyRemoteEvents([root]);
    const before = {
      text: replica.getText(),
      graph: replica.exportEventGraph(),
      pending: replica.getPendingRemoteCount(),
    };

    expect(() => replica.applyRemoteEvents([valid, invalid])).toThrow();
    expect(replica.getText()).toBe(before.text);
    expect(replica.exportEventGraph()).toEqual(before.graph);
    expect(replica.getPendingRemoteCount()).toBe(before.pending);

    mutateCallerOwnedEvent(valid);
    mutateCallerOwnedEvent(invalid);

    const retry = [
      insertEvent("alice:0", [root.id], 1, "a"),
      insertEvent("alice:1", ["alice:0"], 2, "b"),
    ];
    replica.applyRemoteEvents(retry);
    expect(replica.getText()).toBe("rab");
    mutateCallerOwnedEvent(retry[0]!);
    mutateCallerOwnedEvent(retry[1]!);
    expect(replica.getText()).toBe("rab");
    expect(replica.exportEventGraph().at(-1)).toMatchObject({
      operation: { text: "b", index: 2 },
    });
  });
});
