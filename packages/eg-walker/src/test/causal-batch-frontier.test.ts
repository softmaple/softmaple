import { describe, expect, it } from "vitest";

import { OPERATION_TYPE } from "../constants/operation-types";
import { createCausalEventBatchBuilder } from "../core/causal-event-batch";
import { EgWalkerReplica } from "../core/replica";
import type { GraphEvent } from "../types";

const insert = (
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

const toCausalBatch = (events: ReadonlyArray<GraphEvent>) => {
  const builder = createCausalEventBatchBuilder(events.length);
  for (const event of events) {
    if (event.operation.type !== OPERATION_TYPE.INSERT) {
      throw new Error("test helper only builds insert batches");
    }
    builder.appendInsert(
      event.id,
      event.parentVersion,
      event.operation.index,
      event.operation.text,
      event.timestamp,
    );
  }
  return builder.finish();
};

describe("appendCausalColumns deferred frontier updates", () => {
  it("matches per-event applyRemoteEvents frontier for a linear extension", () => {
    const root = insert("root:0", [], 0, "r");
    const chain = Array.from({ length: 32 }, (_, index) =>
      insert(
        `alice:${index}`,
        [index === 0 ? root.id : `alice:${index - 1}`],
        index + 1,
        "x",
      ),
    );

    const causal = new EgWalkerReplica("causal");
    const remote = new EgWalkerReplica("remote");
    causal.applyRemoteEvents([root]);
    remote.applyRemoteEvents([root]);
    causal.applyCausalBatch(toCausalBatch(chain));
    remote.applyRemoteEvents(chain);

    expect([...causal.getFrontier()]).toEqual([...remote.getFrontier()]);
    expect(causal.getText()).toBe(remote.getText());
    expect(causal.exportEventGraph()).toEqual(remote.exportEventGraph());
  });

  it("preserves concurrent tip order after a shared-parent batch", () => {
    const root = insert("root:0", [], 0, "r");
    const left = insert("alice:0", [root.id], 1, "a");
    const right = insert("bob:0", [root.id], 1, "b");
    const merge = insert("carol:0", [left.id, right.id], 3, "c");

    const causal = new EgWalkerReplica("causal");
    const remote = new EgWalkerReplica("remote");
    for (const replica of [causal, remote]) {
      replica.applyRemoteEvents([root]);
    }
    causal.applyCausalBatch(toCausalBatch([left, right]));
    remote.applyRemoteEvents([left, right]);

    expect([...causal.getFrontier()]).toEqual([...remote.getFrontier()]);
    expect([...causal.getFrontier()]).toEqual([left.id, right.id]);

    causal.applyCausalBatch(toCausalBatch([merge]));
    remote.applyRemoteEvents([merge]);
    expect([...causal.getFrontier()]).toEqual([merge.id]);
    expect(causal.getText()).toBe(remote.getText());
  });

  it("rolls back deferred frontier updates when a later event fails", () => {
    const root = insert("root:0", [], 0, "r");
    const replica = new EgWalkerReplica("receiver");
    replica.applyRemoteEvents([root]);
    const before = {
      frontier: [...replica.getFrontier()],
      text: replica.getText(),
      graph: replica.exportEventGraph(),
    };

    const valid = insert("alice:0", [root.id], 1, "a");
    const invalid = insert("alice:1", [valid.id], 99, "!");
    expect(() =>
      replica.applyCausalBatch(toCausalBatch([valid, invalid])),
    ).toThrow();

    expect([...replica.getFrontier()]).toEqual(before.frontier);
    expect(replica.getText()).toBe(before.text);
    expect(replica.exportEventGraph()).toEqual(before.graph);
  });
});
