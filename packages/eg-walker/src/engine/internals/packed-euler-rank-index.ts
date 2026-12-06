const MARKERS_PER_NODE = 3;
const MAX_MARKER_ID = 0xffff_ffff;
const MAX_NODE_HANDLE = Math.floor(
  (MAX_MARKER_ID - (MARKERS_PER_NODE - 1)) / MARKERS_PER_NODE,
);

const LEAF_CAPACITY = 32;
const MAX_INSERT_RUN = MARKERS_PER_NODE;
const BRANCH_FACTOR = 32;

const LOCATION_SLOT_SHIFT = 7;
const LOCATION_SLOT_STRIDE = 1 << LOCATION_SLOT_SHIFT;
const LOCATION_SLOT_MASK = LOCATION_SLOT_STRIDE - 1;
const MAX_LEAF_ID = 0xffff_ffff >>> LOCATION_SLOT_SHIFT;

export const PACKED_EULER_BOUNDARY = {
  Start: 0,
  Visit: 1,
  End: 2,
} as const;

export type PackedEulerBoundary =
  (typeof PACKED_EULER_BOUNDARY)[keyof typeof PACKED_EULER_BOUNDARY];

export type PackedEulerNodeHandle = number;

interface NodeBase {
  parent: InternalNode | null;
  childIndex: number;
  visitCount: number;
}

interface LeafNode extends NodeBase {
  readonly kind: "leaf";
  readonly id: number;
  readonly markers: number[];
}

interface InternalNode extends NodeBase {
  readonly kind: "internal";
  readonly children: TreeNode[];
}

type TreeNode = LeafNode | InternalNode;

/**
 * Ranked, insertion-only Euler sequence specialized for Fugue markers.
 *
 * Every Fugue node owns three stable numeric markers:
 * START, VISIT, and END. Only VISIT contributes one unit to the record rank
 * (the synthetic root VISIT contributes zero). Callers insert relative to a
 * stable marker handle, so the tree needs neither general index lookup nor the
 * prepare/effect/anchor weight arrays maintained by {@link IndexedSequence}.
 *
 * Fixed-capacity leaves keep marker movement bounded while dense numeric
 * arrays map each marker to its encoded leaf and slot without marker or
 * WeakMap location objects. Keeping these short-lived replay indexes in V8's
 * packed integer arrays also avoids retaining cumulative ArrayBuffer backing
 * stores across many transient critical-section engines. Leaf and internal
 * splits are deterministic, giving worst-case logarithmic height independent
 * of event IDs or arrival order.
 */
export class PackedEulerRankIndex {
  private root!: TreeNode;
  private leavesById: Array<LeafNode | undefined> = [];
  private locations: number[] = [];
  private nextLeafId = 1;
  private nextNodeHandle = 1;
  private structuralOperationCount = 0;

  constructor() {
    this.reset();
  }

  /** Reset to the synthetic root and return its node handle. */
  reset(): PackedEulerNodeHandle {
    // Leaf id 0 is the unavailable-location sentinel. Store an explicit value
    // at slot 0 so V8 can keep the following dense ids in a packed array.
    this.leavesById = [undefined];
    this.locations = [];
    this.nextLeafId = 1;
    this.nextNodeHandle = 1;
    this.structuralOperationCount = 0;

    const root = this.createLeaf();
    root.markers.push(
      markerId(0, PACKED_EULER_BOUNDARY.Start),
      markerId(0, PACKED_EULER_BOUNDARY.Visit),
      markerId(0, PACKED_EULER_BOUNDARY.End),
    );
    // The synthetic root VISIT is an ordering sentinel, not a record.
    root.visitCount = 0;
    this.root = root;
    const base = root.id * LOCATION_SLOT_STRIDE;
    for (let slot = 0; slot < MARKERS_PER_NODE; slot++) {
      this.locations[root.markers[slot]!] = base + slot;
    }
    return 0;
  }

  allocateNode(): PackedEulerNodeHandle {
    if (this.nextNodeHandle > MAX_NODE_HANDLE) {
      throw new Error("Packed Euler node capacity exceeded");
    }
    return this.nextNodeHandle++;
  }

  /**
   * Insert START/VISIT/END immediately before a stable target marker.
   * Returns the new VISIT's record rank without a second tree walk.
   */
  insertNodeBefore(
    targetNode: PackedEulerNodeHandle,
    targetBoundary: PackedEulerBoundary,
    node: PackedEulerNodeHandle,
  ): number {
    return this.insertNodeBeforeInternal(
      targetNode,
      targetBoundary,
      node,
      true,
    )!;
  }

  /** Insert a node when the caller already knows its document position. */
  insertNodeBeforeUnranked(
    targetNode: PackedEulerNodeHandle,
    targetBoundary: PackedEulerBoundary,
    node: PackedEulerNodeHandle,
  ): void {
    this.insertNodeBeforeInternal(targetNode, targetBoundary, node, false);
  }

  private insertNodeBeforeInternal(
    targetNode: PackedEulerNodeHandle,
    targetBoundary: PackedEulerBoundary,
    node: PackedEulerNodeHandle,
    collectRank: boolean,
  ): number | undefined {
    this.assertAllocatedNode(targetNode);
    this.assertAllocatedNode(node);
    const firstMarker = node * MARKERS_PER_NODE;
    this.assertMarkerRunAvailable(firstMarker, MARKERS_PER_NODE);

    const targetMarker = targetNode * MARKERS_PER_NODE + targetBoundary;
    const location = this.requireLocation(targetMarker);
    const leaf = this.leavesById[location >>> LOCATION_SLOT_SHIFT]!;
    const slot = location & LOCATION_SLOT_MASK;
    const rank = collectRank ? this.visitRankBeforeLeaf(leaf, slot) : undefined;
    this.insertRun(leaf, slot, firstMarker, MARKERS_PER_NODE);
    return rank;
  }

  /**
   * Insert the right half created by a run/placeholder split.
   *
   * START(right), VISIT(right) follow VISIT(left), while END(right) precedes
   * END(left). Existing right children of `left` are consequently enclosed by
   * the new continuation, matching FugueOrderIndex's forced-parent rewrite.
   */
  insertSplitContinuation(
    leftNode: PackedEulerNodeHandle,
    rightNode: PackedEulerNodeHandle,
  ): void {
    this.assertAllocatedNode(leftNode);
    this.assertAllocatedNode(rightNode);
    if (leftNode === 0) {
      throw new Error("Cannot split the synthetic Euler root");
    }

    const rightStart = rightNode * MARKERS_PER_NODE;
    this.assertMarkerRunAvailable(rightStart, MARKERS_PER_NODE);

    const leftVisit = this.requireLocation(
      leftNode * MARKERS_PER_NODE + PACKED_EULER_BOUNDARY.Visit,
    );
    this.insertRun(
      this.leavesById[leftVisit >>> LOCATION_SLOT_SHIFT]!,
      (leftVisit & LOCATION_SLOT_MASK) + 1,
      rightStart,
      2,
    );

    // The first insertion may split the leaf, so resolve END(left) again from
    // its stable numeric handle before inserting END(right).
    const leftEnd = this.requireLocation(
      leftNode * MARKERS_PER_NODE + PACKED_EULER_BOUNDARY.End,
    );
    this.insertRun(
      this.leavesById[leftEnd >>> LOCATION_SLOT_SHIFT]!,
      leftEnd & LOCATION_SLOT_MASK,
      rightStart + PACKED_EULER_BOUNDARY.End,
      1,
    );
  }

  rankOfVisit(node: PackedEulerNodeHandle): number {
    this.assertAllocatedNode(node);
    const location = this.requireLocation(
      node * MARKERS_PER_NODE + PACKED_EULER_BOUNDARY.Visit,
    );
    return this.visitRankBeforeLeaf(
      this.leavesById[location >>> LOCATION_SLOT_SHIFT]!,
      location & LOCATION_SLOT_MASK,
    );
  }

  getStructuralOperationCount(): number {
    return this.structuralOperationCount;
  }

  restoreStructuralOperationCount(count: number): void {
    this.structuralOperationCount = count;
  }

  /** Diagnostic materialization used by focused model tests. */
  getMarkerOrder(): number[] {
    const result: number[] = [];
    this.visitLeaves(this.root, (leaf) => {
      for (let slot = 0; slot < leaf.markers.length; slot++) {
        result.push(leaf.markers[slot]!);
      }
    });
    return result;
  }

  private assertAllocatedNode(node: PackedEulerNodeHandle): void {
    if (
      ((node | 0) !== node && !Number.isInteger(node)) ||
      node < 0 ||
      node >= this.nextNodeHandle
    ) {
      throw new Error(`Packed Euler node ${node} is unavailable`);
    }
  }

  private assertMarkerRunAvailable(firstMarker: number, count: number): void {
    const locations = this.locations;
    for (let offset = 0; offset < count; offset++) {
      const loc = locations[firstMarker + offset];
      if (loc !== undefined && loc >>> LOCATION_SLOT_SHIFT !== 0) {
        throw new Error(
          `Packed Euler marker ${firstMarker + offset} is in use`,
        );
      }
    }
  }

  private requireLocation(marker: number): number {
    const location = this.locations[marker];
    if (location === undefined) {
      throw new Error(`Packed Euler marker ${marker} is unavailable`);
    }
    const leafId = location >>> LOCATION_SLOT_SHIFT;
    const leaf = this.leavesById[leafId];
    const slot = location & LOCATION_SLOT_MASK;
    if (
      leafId === 0 ||
      leaf === undefined ||
      slot >= leaf.markers.length ||
      leaf.markers[slot] !== marker
    ) {
      throw new Error(`Packed Euler marker ${marker} is unavailable`);
    }
    return location;
  }

  private visitRankBeforeLeaf(leaf: LeafNode, locationSlot: number): number {
    const markers = leaf.markers;
    let rank = 0;
    for (let slot = 0; slot < locationSlot; slot++) {
      const marker = markers[slot]!;
      if (marker !== 1 && marker % 3 === 1) {
        rank++;
      }
    }
    let structuralOps = locationSlot;

    let current: TreeNode = leaf;
    while (current.parent !== null) {
      const parent: InternalNode = current.parent;
      const children = parent.children;
      const limit = current.childIndex;
      structuralOps += 1 + limit;
      for (let index = 0; index < limit; index++) {
        rank += children[index]!.visitCount;
      }
      current = parent;
    }
    this.structuralOperationCount += structuralOps;
    return rank;
  }

  private insertRun(
    leaf: LeafNode,
    slot: number,
    firstMarker: number,
    count: number,
  ): void {
    const markers = leaf.markers;
    const oldLength = markers.length;
    if (slot < 0 || slot > oldLength) {
      throw new Error(`Packed Euler leaf slot ${slot} is out of bounds`);
    }
    if (count <= 0 || count > MAX_INSERT_RUN) {
      throw new Error(`Packed Euler marker run length ${count} is invalid`);
    }
    const newLength = oldLength + count;
    const locations = this.locations;
    const leafBase = leaf.id * LOCATION_SLOT_STRIDE;

    // Shift suffix upward and update each shifted marker's encoded location
    // in a single pass, avoiding Array.prototype.splice allocations.
    markers.length = newLength;
    for (let index = oldLength - 1; index >= slot; index--) {
      const moved = markers[index]!;
      const dest = index + count;
      markers[dest] = moved;
      locations[moved] = leafBase + dest;
    }

    let visitDelta: number;
    if (count === 3) {
      markers[slot] = firstMarker;
      markers[slot + 1] = firstMarker + 1;
      markers[slot + 2] = firstMarker + 2;
      locations[firstMarker] = leafBase + slot;
      locations[firstMarker + 1] = leafBase + slot + 1;
      locations[firstMarker + 2] = leafBase + slot + 2;
      // A full 3-marker non-root run contains exactly one VISIT marker.
      visitDelta = firstMarker === 0 ? 0 : 1;
    } else if (count === 2) {
      markers[slot] = firstMarker;
      markers[slot + 1] = firstMarker + 1;
      locations[firstMarker] = leafBase + slot;
      locations[firstMarker + 1] = leafBase + slot + 1;
      visitDelta =
        markerVisitWeight(firstMarker) + markerVisitWeight(firstMarker + 1);
    } else {
      markers[slot] = firstMarker;
      locations[firstMarker] = leafBase + slot;
      visitDelta = markerVisitWeight(firstMarker);
    }

    this.structuralOperationCount += 1 + (newLength - slot);
    this.propagateVisitDelta(leaf, visitDelta);

    if (newLength > LEAF_CAPACITY) {
      this.splitLeaf(leaf);
    }
  }

  private propagateVisitDelta(start: TreeNode, delta: number): void {
    let current: TreeNode | null = start;
    let steps = 0;
    while (current !== null) {
      steps++;
      current.visitCount += delta;
      current = current.parent;
    }
    this.structuralOperationCount += steps;
  }

  private splitLeaf(leaf: LeafNode): void {
    const markers = leaf.markers;
    const oldLength = markers.length;
    const midpoint = (oldLength + 1) >>> 1;
    const sibling = this.createLeaf();
    const movedLength = oldLength - midpoint;
    const siblingMarkers = sibling.markers;
    siblingMarkers.length = movedLength;
    const locations = this.locations;
    const siblingBase = sibling.id * LOCATION_SLOT_STRIDE;

    let movedVisitCount = 0;
    for (let offset = 0; offset < movedLength; offset++) {
      const marker = markers[midpoint + offset]!;
      siblingMarkers[offset] = marker;
      if (marker !== 1 && marker % 3 === 1) {
        movedVisitCount++;
      }
      locations[marker] = siblingBase + offset;
    }
    this.structuralOperationCount += 1 + movedLength;
    markers.length = midpoint;
    leaf.visitCount -= movedVisitCount;
    sibling.visitCount = movedVisitCount;
    this.insertSiblingAfter(leaf, sibling);
  }

  private splitInternal(node: InternalNode): void {
    this.structuralOperationCount++;
    const midpoint = (node.children.length + 1) >>> 1;
    const movedChildren = node.children.splice(midpoint);
    const sibling = createInternalNode(movedChildren);
    node.visitCount -= sibling.visitCount;
    this.insertSiblingAfter(node, sibling);
  }

  private insertSiblingAfter(node: TreeNode, sibling: TreeNode): void {
    const parent = node.parent;
    if (parent === null) {
      this.root = createInternalNode([node, sibling]);
      return;
    }

    const children = parent.children;
    const oldLength = children.length;
    const insertionIndex = node.childIndex + 1;
    children.length = oldLength + 1;
    for (let index = oldLength - 1; index >= insertionIndex; index--) {
      const shifted = children[index]!;
      children[index + 1] = shifted;
      shifted.childIndex = index + 1;
    }
    children[insertionIndex] = sibling;
    sibling.parent = parent;
    sibling.childIndex = insertionIndex;
    this.structuralOperationCount += 1 + (oldLength + 1 - insertionIndex);

    // The sibling contains weight moved out of `node`; parent totals do not
    // change. Cascading internal splits preserve that same invariant.
    if (children.length > BRANCH_FACTOR) {
      this.splitInternal(parent);
    }
  }

  private createLeaf(): LeafNode {
    const id = this.nextLeafId++;
    if (id > MAX_LEAF_ID) {
      throw new Error("Packed Euler leaf capacity exceeded");
    }
    const leaf: LeafNode = {
      kind: "leaf",
      id,
      markers: [],
      parent: null,
      childIndex: 0,
      visitCount: 0,
    };
    this.leavesById[id] = leaf;
    return leaf;
  }

  private visitLeaves(node: TreeNode, visit: (leaf: LeafNode) => void): void {
    if (node.kind === "leaf") {
      visit(node);
      return;
    }
    for (const child of node.children) {
      this.visitLeaves(child, visit);
    }
  }
}

const createInternalNode = (children: TreeNode[]): InternalNode => {
  let visitCount = 0;
  const node: InternalNode = {
    kind: "internal",
    children,
    parent: null,
    childIndex: 0,
    visitCount: 0,
  };
  for (let index = 0; index < children.length; index++) {
    const child = children[index]!;
    child.parent = node;
    child.childIndex = index;
    visitCount += child.visitCount;
  }
  node.visitCount = visitCount;
  return node;
};

const markerId = (
  node: PackedEulerNodeHandle,
  boundary: PackedEulerBoundary,
): number => node * MARKERS_PER_NODE + boundary;

const markerVisitWeight = (marker: number): number =>
  marker !== PACKED_EULER_BOUNDARY.Visit &&
  marker % MARKERS_PER_NODE === PACKED_EULER_BOUNDARY.Visit
    ? 1
    : 0;
