export const UTF16_ROPE_TARGET_LEAF = 2_048;
export const UTF16_ROPE_MIN_LEAF = 1_024;
export const UTF16_ROPE_MAX_LEAF = 4_096;
export const UTF16_ROPE_BRANCH_FACTOR = 32;

interface LeafNode {
  readonly kind: "leaf";
  readonly text: string;
  readonly length: number;
  readonly nodeCount: 1;
  readonly height: 0;
  readonly firstCodeUnit: number | undefined;
  readonly lastCodeUnit: number | undefined;
  readonly hasSurrogateCodeUnits: boolean;
  readonly hasSurrogatePairs: boolean;
}

interface BranchNode {
  readonly kind: "branch";
  readonly children: ReadonlyArray<RopeNode>;
  readonly cumulativeEnds: ReadonlyArray<number>;
  readonly length: number;
  readonly nodeCount: number;
  readonly height: number;
  readonly firstCodeUnit: number | undefined;
  readonly lastCodeUnit: number | undefined;
  readonly hasSurrogateCodeUnits: boolean;
  readonly hasSurrogatePairs: boolean;
}

type RopeNode = LeafNode | BranchNode;

interface DeleteResult {
  readonly node: RopeNode | null;
  readonly hasUnderfilledLeaf: boolean;
}

export interface Utf16RopeInstrumentation {
  readonly nodeVisits: number;
  readonly nodeAllocations: number;
  readonly splits: number;
  readonly joins: number;
  readonly flattenCount: number;
  readonly flattenedCodeUnits: number;
}

/**
 * Ephemeral sink for assembling one persistent rope from text and shared rope
 * ranges. A range is copied structurally: fully covered leaves retain their
 * identity and only its boundary leaves may allocate new string payloads.
 */
export interface Utf16RopeAssembler {
  appendText(text: string): void;
  appendRope(rope: PersistentUtf16Rope): void;
  appendSlice(rope: PersistentUtf16Rope, start: number, end?: number): void;
  /** Donate whole source leaves in `[startLeaf, endLeaf)` by identity. */
  appendLeafRange(
    rope: PersistentUtf16Rope,
    startLeaf: number,
    endLeaf: number,
  ): void;
}

const counters = {
  nodeVisits: 0,
  nodeAllocations: 0,
  splits: 0,
  joins: 0,
  flattenCount: 0,
  flattenedCodeUnits: 0,
};

const isHighSurrogate = (codeUnit: number): boolean =>
  codeUnit >= 0xd800 && codeUnit <= 0xdbff;

const isLowSurrogate = (codeUnit: number): boolean =>
  codeUnit >= 0xdc00 && codeUnit <= 0xdfff;

const createBmpLeaf = (
  text: string,
  firstCodeUnit?: number,
  lastCodeUnit?: number,
): LeafNode => {
  counters.nodeAllocations++;
  const length = text.length;
  return {
    kind: "leaf",
    text,
    length,
    nodeCount: 1,
    height: 0,
    firstCodeUnit:
      firstCodeUnit !== undefined
        ? firstCodeUnit
        : length === 0
          ? undefined
          : text.charCodeAt(0),
    lastCodeUnit:
      lastCodeUnit !== undefined
        ? lastCodeUnit
        : length === 0
          ? undefined
          : text.charCodeAt(length - 1),
    hasSurrogateCodeUnits: false,
    hasSurrogatePairs: false,
  };
};

const leaf = (text: string, knownBmp: boolean = false): LeafNode => {
  if (knownBmp) {
    return createBmpLeaf(text);
  }
  counters.nodeAllocations++;
  const length = text.length;
  let hasSurrogateCodeUnits = false;
  let hasSurrogatePairs = false;
  let previous = -1;
  for (let index = 0; index < length; index++) {
    const current = text.charCodeAt(index);
    if (current >= 0xd800 && current <= 0xdfff) {
      hasSurrogateCodeUnits = true;
      if (
        previous >= 0xd800 &&
        previous <= 0xdbff &&
        current >= 0xdc00 &&
        current <= 0xdfff
      ) {
        hasSurrogatePairs = true;
      }
    }
    previous = current;
  }
  return {
    kind: "leaf",
    text,
    length,
    nodeCount: 1,
    height: 0,
    firstCodeUnit: length === 0 ? undefined : text.charCodeAt(0),
    lastCodeUnit: length === 0 ? undefined : text.charCodeAt(length - 1),
    hasSurrogateCodeUnits,
    hasSurrogatePairs,
  };
};

/** Cheap conservative signal used by replay to skip scalar-boundary lookups. */
export const containsUtf16SurrogateCodeUnit = (text: string): boolean => {
  for (let index = 0; index < text.length; index++) {
    const codeUnit = text.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdfff) {
      return true;
    }
  }
  return false;
};

const EMPTY_LEAF = createBmpLeaf("");

const DELETED_WHOLE: DeleteResult = {
  node: null,
  hasUnderfilledLeaf: false,
};

/**
 * Wrap a freshly-built non-empty child array into a branch, computing
 * `cumulativeEnds` and the UTF-16 metadata in one pass. Callers pass an array
 * that nothing else references or mutates afterwards.
 */
const branch = (children: RopeNode[]): BranchNode => {
  counters.nodeAllocations++;
  let length = 0;
  let nodeCount = 1;
  let hasSurrogateCodeUnits = false;
  let hasSurrogatePairs = false;
  let firstCodeUnit: number | undefined;
  let previousLastCodeUnit: number | undefined;
  const count = children.length;
  const cumulativeEnds = new Array<number>(count);
  for (let index = 0; index < count; index++) {
    const child = children[index]!;
    length += child.length;
    cumulativeEnds[index] = length;
    nodeCount += child.nodeCount;
    if (child.hasSurrogateCodeUnits) {
      hasSurrogateCodeUnits = true;
      if (
        child.hasSurrogatePairs ||
        (previousLastCodeUnit !== undefined &&
          child.firstCodeUnit !== undefined &&
          isHighSurrogate(previousLastCodeUnit) &&
          isLowSurrogate(child.firstCodeUnit))
      ) {
        hasSurrogatePairs = true;
      }
    }
    if (firstCodeUnit === undefined && child.firstCodeUnit !== undefined) {
      firstCodeUnit = child.firstCodeUnit;
    }
    if (child.lastCodeUnit !== undefined) {
      previousLastCodeUnit = child.lastCodeUnit;
    }
  }
  return {
    kind: "branch",
    children,
    cumulativeEnds,
    length,
    nodeCount,
    height: children[0]!.height + 1,
    firstCodeUnit,
    lastCodeUnit: previousLastCodeUnit,
    hasSurrogateCodeUnits,
    hasSurrogatePairs,
  };
};

/**
 * Fast path for replacing a single child of a branch with another node of the
 * same height (the common case for single-keystroke edits). Reuses unchanged
 * prefix metadata and updates `cumulativeEnds` incrementally from `childIndex`.
 */
const replaceBranchChild = (
  node: BranchNode,
  childIndex: number,
  replacement: RopeNode,
): BranchNode => {
  const oldChildren = node.children;
  const oldChild = oldChildren[childIndex]!;
  const count = oldChildren.length;
  const children = oldChildren.slice();
  children[childIndex] = replacement;
  if (!node.hasSurrogateCodeUnits && !replacement.hasSurrogateCodeUnits) {
    const deltaLength = replacement.length - oldChild.length;
    const oldEnds = node.cumulativeEnds;
    const cumulativeEnds = oldEnds.slice();
    for (let index = childIndex; index < count; index++) {
      cumulativeEnds[index] = oldEnds[index]! + deltaLength;
    }
    counters.nodeAllocations++;
    return {
      kind: "branch",
      children,
      cumulativeEnds,
      length: node.length + deltaLength,
      nodeCount: node.nodeCount + (replacement.nodeCount - oldChild.nodeCount),
      height: node.height,
      firstCodeUnit:
        childIndex === 0 ? replacement.firstCodeUnit : node.firstCodeUnit,
      lastCodeUnit:
        childIndex === count - 1 ? replacement.lastCodeUnit : node.lastCodeUnit,
      hasSurrogateCodeUnits: false,
      hasSurrogatePairs: false,
    };
  }
  return branch(children);
};

/**
 * Immutable UTF-16 rope. Leaves are persistent and branch fan-out is capped
 * at 32; edits rebuild only the shallow branch spine and seam leaves while
 * retaining every untouched leaf by identity.
 */
export class PersistentUtf16Rope {
  private constructor(private readonly root: RopeNode) {}

  static from(text: string): PersistentUtf16Rope {
    return text.length === 0
      ? new PersistentUtf16Rope(EMPTY_LEAF)
      : new PersistentUtf16Rope(buildTree(chunkText(text)));
  }

  /**
   * Build a rope from already-persistent rope spans and newly-produced text.
   *
   * String segments are joined and chunked in batches. Rope segments donate
   * their immutable leaves by identity, so replay can assemble a checkpoint
   * document without flattening or copying every untouched leaf payload.
   * Only the shallow branch hierarchy is rebuilt.
   */
  static fromSegments(
    segments: ReadonlyArray<string | PersistentUtf16Rope>,
  ): PersistentUtf16Rope {
    if (segments.length === 1) {
      const only = segments[0];
      if (only instanceof PersistentUtf16Rope) {
        return only;
      }
    }

    return PersistentUtf16Rope.assemble((assembler) => {
      for (const segment of segments) {
        if (typeof segment === "string") {
          assembler.appendText(segment);
        } else {
          assembler.appendRope(segment);
        }
      }
    });
  }

  /**
   * Assemble a rope in one pass without constructing temporary rope roots for
   * shared slices. Appending to a retained sink after {@link write} returns
   * cannot mutate the immutable result.
   */
  static assemble(
    write: (assembler: Utf16RopeAssembler) => void,
  ): PersistentUtf16Rope {
    const leaves: LeafNode[] = [];
    const sourceLeavesByRope = new WeakMap<
      PersistentUtf16Rope,
      ReadonlyArray<LeafNode>
    >();
    let textParts: string[] = [];
    const flushText = (): void => {
      if (textParts.length === 0) {
        return;
      }
      leaves.push(...chunkText(textParts.join("")));
      textParts = [];
    };
    const sourceLeavesOf = (
      rope: PersistentUtf16Rope,
    ): ReadonlyArray<LeafNode> => {
      let sourceLeaves = sourceLeavesByRope.get(rope);
      if (sourceLeaves === undefined) {
        sourceLeaves = collectLeaves(rope.root);
        sourceLeavesByRope.set(rope, sourceLeaves);
      }
      return sourceLeaves;
    };
    const appendLeafRange = (
      rope: PersistentUtf16Rope,
      startLeaf: number,
      endLeaf: number,
    ): void => {
      const sourceLeaves = sourceLeavesOf(rope);
      assertLeafRange(startLeaf, endLeaf, sourceLeaves.length);
      if (startLeaf === endLeaf) {
        return;
      }
      flushText();
      for (let index = startLeaf; index < endLeaf; index++) {
        leaves.push(sourceLeaves[index]!);
      }
    };

    const assembler: Utf16RopeAssembler = {
      appendText: (text) => {
        if (text.length > 0) {
          textParts.push(text);
        }
      },
      appendRope: (rope) => {
        if (rope.length === 0) {
          return;
        }
        appendLeafRange(rope, 0, sourceLeavesOf(rope).length);
      },
      appendSlice: (rope, start, end = rope.length) => {
        assertSlice(start, end, rope.length);
        if (start === end) {
          return;
        }
        if (start === 0 && end === rope.length) {
          appendLeafRange(rope, 0, sourceLeavesOf(rope).length);
          return;
        }
        flushText();
        collectSliceLeaves(rope.root, start, end, 0, leaves);
      },
      appendLeafRange,
    };

    write(assembler);
    flushText();

    return new PersistentUtf16Rope(buildTree(leaves));
  }

  static resetInstrumentation(): void {
    counters.nodeVisits = 0;
    counters.nodeAllocations = 0;
    counters.splits = 0;
    counters.joins = 0;
    counters.flattenCount = 0;
    counters.flattenedCodeUnits = 0;
  }

  static getInstrumentation(): Utf16RopeInstrumentation {
    return { ...counters };
  }

  get length(): number {
    return this.root.length;
  }

  get nodeCount(): number {
    return this.root.nodeCount;
  }

  get height(): number {
    return this.root.height;
  }

  /** Whether any UTF-16 surrogate code unit exists in this rope. */
  get hasSurrogateCodeUnits(): boolean {
    return this.root.hasSurrogateCodeUnits;
  }

  /** Whether this rope contains an adjacent high/low surrogate pair. */
  get hasSurrogatePairs(): boolean {
    return this.root.hasSurrogatePairs;
  }

  insert(index: number, text: string): PersistentUtf16Rope {
    assertIndex(index, this.length, true);
    if (text.length === 0) {
      return this;
    }
    counters.joins++;
    const replacement = insertIntoNode(this.root, index, text);
    return new PersistentUtf16Rope(
      Array.isArray(replacement)
        ? buildFromSameHeightNodes(replacement)
        : replacement,
    );
  }

  delete(index: number, length: number): PersistentUtf16Rope {
    assertRange(index, length, this.length);
    if (length === 0) {
      return this;
    }
    counters.splits += 2;
    if (length === this.length) {
      return new PersistentUtf16Rope(EMPTY_LEAF);
    }
    const deleted = deleteFromNode(this.root, index, index + length);
    const next = collapseRoot(deleted.node ?? EMPTY_LEAF);
    if (!deleted.hasUnderfilledLeaf || next.kind === "leaf") {
      return new PersistentUtf16Rope(next);
    }
    let rebalanced = rebalanceLeafContaining(
      next,
      Math.min(index, next.length - 1),
    );
    if (index > 0) {
      rebalanced = rebalanceLeafContaining(
        rebalanced,
        Math.min(index - 1, rebalanced.length - 1),
      );
    }
    return new PersistentUtf16Rope(rebalanced);
  }

  slice(start: number, end: number = this.length): string {
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end < start ||
      end > this.length
    ) {
      throw new Error(
        `Invalid rope slice [${start}, ${end}) for length ${this.length}`,
      );
    }
    if (start === end) {
      return "";
    }
    const parts: string[] = [];
    collectSlice(this.root, start, end, 0, parts);
    return parts.join("");
  }

  /**
   * Return a persistent rope slice while retaining every fully-covered leaf
   * by identity. At most the two boundary leaves need new string payloads.
   */
  sliceRope(start: number, end: number = this.length): PersistentUtf16Rope {
    assertSlice(start, end, this.length);
    if (start === 0 && end === this.length) {
      return this;
    }
    if (start === end) {
      return new PersistentUtf16Rope(EMPTY_LEAF);
    }

    const leaves: LeafNode[] = [];
    collectSliceLeaves(this.root, start, end, 0, leaves);
    return new PersistentUtf16Rope(buildTree(leaves));
  }

  codeUnitAt(index: number): number | undefined {
    if (!Number.isSafeInteger(index) || index < 0 || index >= this.length) {
      return undefined;
    }
    let node = this.root;
    let offset = index;
    while (node.kind === "branch") {
      counters.nodeVisits++;
      const childIndex = lowerBound(node.cumulativeEnds, offset + 1);
      const previousEnd =
        childIndex === 0 ? 0 : node.cumulativeEnds[childIndex - 1]!;
      offset -= previousEnd;
      node = node.children[childIndex]!;
    }
    counters.nodeVisits++;
    return node.text.charCodeAt(offset);
  }

  toString(): string {
    counters.flattenCount++;
    counters.flattenedCodeUnits += this.length;
    if (this.root.kind === "leaf") {
      return this.root.text;
    }
    return collectLeaves(this.root)
      .map((candidate) => candidate.text)
      .join("");
  }

  /** Add identity-unique leaf payload bytes to a shared accounting set. */
  collectUniqueLeafBytes(seen: Set<object>): number {
    let bytes = 0;
    for (const candidate of collectLeaves(this.root)) {
      if (!seen.has(candidate)) {
        seen.add(candidate);
        bytes += candidate.length * 2;
      }
    }
    return bytes;
  }

  /** Test/diagnostic hook for verifying structural sharing. */
  getLeafIdentities(): ReadonlyArray<object> {
    return collectLeaves(this.root);
  }

  getLeafLengths(): ReadonlyArray<number> {
    return collectLeaves(this.root).map((candidate) => candidate.length);
  }

  /** Ordered leaf boundaries used when an assembler preserves interior leaves. */
  getLeafBoundaries(): ReadonlyArray<number> {
    const boundaries = [0];
    let end = 0;
    for (const candidate of collectLeaves(this.root)) {
      end += candidate.length;
      boundaries.push(end);
    }
    return boundaries;
  }

  getMaxBranchWidth(): number {
    let max = 0;
    const stack: RopeNode[] = [this.root];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (node.kind === "leaf") {
        continue;
      }
      max = Math.max(max, node.children.length);
      stack.push(...node.children);
    }
    return max;
  }
}

const chunkText = (text: string, knownBmp: boolean = false): LeafNode[] => {
  if (text.length === 0) {
    return [];
  }
  const count = Math.max(1, Math.ceil(text.length / UTF16_ROPE_TARGET_LEAF));
  const base = Math.floor(text.length / count);
  const extra = text.length % count;
  const result = new Array<LeafNode>(count);
  let offset = 0;
  for (let index = 0; index < count; index++) {
    const size = base + (index < extra ? 1 : 0);
    const chunk = count === 1 ? text : text.slice(offset, offset + size);
    result[index] = leaf(chunk, knownBmp);
    offset += size;
  }
  return result;
};

const insertIntoNode = (
  node: RopeNode,
  index: number,
  text: string,
): RopeNode | RopeNode[] => {
  counters.nodeVisits++;
  if (node.kind === "leaf") {
    const knownBmp =
      !node.hasSurrogateCodeUnits && !containsUtf16SurrogateCodeUnit(text);
    const totalLength = node.length + text.length;
    if (knownBmp && totalLength <= UTF16_ROPE_TARGET_LEAF) {
      if (index === node.length) {
        return createBmpLeaf(
          node.text + text,
          node.length === 0 ? text.charCodeAt(0) : node.firstCodeUnit,
          text.charCodeAt(text.length - 1),
        );
      }
      if (index === 0) {
        return createBmpLeaf(
          text + node.text,
          text.charCodeAt(0),
          node.length === 0
            ? text.charCodeAt(text.length - 1)
            : node.lastCodeUnit,
        );
      }
      return createBmpLeaf(
        `${node.text.slice(0, index)}${text}${node.text.slice(index)}`,
        node.firstCodeUnit,
        node.lastCodeUnit,
      );
    }
    const combined =
      index === node.length
        ? node.text + text
        : index === 0
          ? text + node.text
          : `${node.text.slice(0, index)}${text}${node.text.slice(index)}`;
    if (totalLength <= UTF16_ROPE_TARGET_LEAF) {
      return leaf(combined, knownBmp);
    }
    return chunkText(combined, knownBmp);
  }

  const childIndex =
    index === node.length
      ? node.children.length - 1
      : lowerBound(node.cumulativeEnds, index + 1);
  const childStart =
    childIndex === 0 ? 0 : node.cumulativeEnds[childIndex - 1]!;
  const replacement = insertIntoNode(
    node.children[childIndex]!,
    index - childStart,
    text,
  );
  if (!Array.isArray(replacement)) {
    return replaceBranchChild(node, childIndex, replacement);
  }
  const children = spliceChildren(
    node.children,
    childIndex,
    childIndex + 1,
    replacement,
  );
  return children.length <= UTF16_ROPE_BRANCH_FACTOR
    ? branch(children)
    : partitionLevel(children).map((group) => branch(group));
};

/**
 * Copy `children` with `[start, end)` replaced by `replacements`.
 */
const spliceChildren = (
  children: ReadonlyArray<RopeNode>,
  start: number,
  end: number,
  replacements: ReadonlyArray<RopeNode>,
): RopeNode[] => {
  if (replacements.length === end - start) {
    const spliced = children.slice();
    for (let offset = 0; offset < replacements.length; offset++) {
      spliced[start + offset] = replacements[offset]!;
    }
    return spliced;
  }
  const spliced = new Array<RopeNode>(
    children.length - (end - start) + replacements.length,
  );
  let target = 0;
  for (let index = 0; index < start; index++) {
    spliced[target++] = children[index]!;
  }
  for (let index = 0; index < replacements.length; index++) {
    spliced[target++] = replacements[index]!;
  }
  for (let index = end; index < children.length; index++) {
    spliced[target++] = children[index]!;
  }
  return spliced;
};

const deleteFromNode = (
  node: RopeNode,
  start: number,
  end: number,
): DeleteResult => {
  counters.nodeVisits++;
  if (start <= 0 && end >= node.length) {
    return DELETED_WHOLE;
  }
  if (node.kind === "leaf") {
    const clampedStart = start < 0 ? 0 : start;
    const clampedEnd = end > node.length ? node.length : end;
    const remaining =
      clampedStart === 0
        ? node.text.slice(clampedEnd)
        : clampedEnd === node.length
          ? node.text.slice(0, clampedStart)
          : `${node.text.slice(0, clampedStart)}${node.text.slice(clampedEnd)}`;
    return {
      node:
        remaining.length === 0
          ? null
          : leaf(remaining, !node.hasSurrogateCodeUnits),
      hasUnderfilledLeaf:
        remaining.length > 0 && remaining.length < UTF16_ROPE_MIN_LEAF,
    };
  }

  // Only the children holding `start` and `end - 1` can keep part of their
  // text; every child between them is deleted whole.
  const first = lowerBound(node.cumulativeEnds, start + 1);
  const last = lowerBound(node.cumulativeEnds, end);
  const head = deleteFromChild(node, first, start, end);
  if (first === last && head.node !== null) {
    return {
      node: replaceBranchChild(node, first, head.node),
      hasUnderfilledLeaf: head.hasUnderfilledLeaf,
    };
  }
  const tail =
    last === first ? DELETED_WHOLE : deleteFromChild(node, last, start, end);
  const kept =
    head.node === null
      ? tail.node === null
        ? []
        : [tail.node]
      : tail.node === null
        ? [head.node]
        : [head.node, tail.node];
  const children = spliceChildren(node.children, first, last + 1, kept);
  return {
    node: children.length === 0 ? null : branch(children),
    hasUnderfilledLeaf: head.hasUnderfilledLeaf || tail.hasUnderfilledLeaf,
  };
};

/** Delete `[start, end)`, in parent offsets, from one child of `parent`. */
const deleteFromChild = (
  parent: BranchNode,
  childIndex: number,
  start: number,
  end: number,
): DeleteResult => {
  const child = parent.children[childIndex]!;
  const childStart =
    childIndex === 0 ? 0 : parent.cumulativeEnds[childIndex - 1]!;
  if (start <= childStart && end >= childStart + child.length) {
    return DELETED_WHOLE;
  }
  return deleteFromNode(
    child,
    Math.max(0, start - childStart),
    Math.min(child.length, end - childStart),
  );
};

const rebalanceLeafContaining = (root: RopeNode, index: number): RopeNode => {
  if (root.kind === "leaf" || index < 0 || index >= root.length) {
    return root;
  }
  const target = locateLeaf(root, index);
  if (target.leaf.length >= UTF16_ROPE_MIN_LEAF) {
    return root;
  }

  const targetEnd = target.start + target.leaf.length;
  const left =
    targetEnd < root.length ? target : locateLeaf(root, target.start - 1);
  const right = targetEnd < root.length ? locateLeaf(root, targetEnd) : target;
  const rangeStart = left.start;
  const rangeEnd = right.start + right.leaf.length;
  const combined = `${left.leaf.text}${right.leaf.text}`;
  const removed = collapseRoot(
    deleteFromNode(root, rangeStart, rangeEnd).node ?? EMPTY_LEAF,
  );
  const replacement = insertIntoNode(removed, rangeStart, combined);
  return Array.isArray(replacement)
    ? buildFromSameHeightNodes(replacement)
    : replacement;
};

const locateLeaf = (
  root: RopeNode,
  index: number,
): { readonly leaf: LeafNode; readonly start: number } => {
  let node = root;
  let offset = index;
  let start = 0;
  while (node.kind === "branch") {
    counters.nodeVisits++;
    const childIndex = lowerBound(node.cumulativeEnds, offset + 1);
    const previousEnd =
      childIndex === 0 ? 0 : node.cumulativeEnds[childIndex - 1]!;
    start += previousEnd;
    offset -= previousEnd;
    node = node.children[childIndex]!;
  }
  counters.nodeVisits++;
  return { leaf: node, start };
};

const partitionLevel = (nodes: ReadonlyArray<RopeNode>): RopeNode[][] => {
  const groupCount = Math.max(
    1,
    Math.ceil(nodes.length / UTF16_ROPE_BRANCH_FACTOR),
  );
  const baseSize = Math.floor(nodes.length / groupCount);
  const extra = nodes.length % groupCount;
  const groups: RopeNode[][] = [];
  let offset = 0;
  for (let group = 0; group < groupCount; group++) {
    const size = baseSize + (group < extra ? 1 : 0);
    groups.push(nodes.slice(offset, offset + size));
    offset += size;
  }
  return groups;
};

const buildFromSameHeightNodes = (nodes: ReadonlyArray<RopeNode>): RopeNode => {
  let level = nodes;
  while (level.length > 1) {
    level = partitionLevel(level).map((group) => branch(group));
  }
  return collapseRoot(level[0] ?? EMPTY_LEAF);
};

const collapseRoot = (node: RopeNode): RopeNode => {
  let root = node;
  while (root.kind === "branch" && root.children.length === 1) {
    root = root.children[0]!;
  }
  return root;
};

const buildTree = (leaves: ReadonlyArray<LeafNode>): RopeNode => {
  if (leaves.length === 0) {
    return EMPTY_LEAF;
  }
  let level: RopeNode[] = [...leaves];
  while (level.length > 1) {
    const groupCount = Math.ceil(level.length / UTF16_ROPE_BRANCH_FACTOR);
    const baseSize = Math.floor(level.length / groupCount);
    const extra = level.length % groupCount;
    const next: RopeNode[] = [];
    let offset = 0;
    for (let group = 0; group < groupCount; group++) {
      const size = baseSize + (group < extra ? 1 : 0);
      next.push(branch(level.slice(offset, offset + size)));
      offset += size;
    }
    level = next;
  }
  return level[0]!;
};

const collectLeaves = (root: RopeNode): LeafNode[] => {
  const leaves: LeafNode[] = [];
  appendLeaves(root, leaves);
  return leaves;
};

const appendLeaves = (root: RopeNode, leaves: LeafNode[]): void => {
  const stack: RopeNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    counters.nodeVisits++;
    if (node.kind === "leaf") {
      if (node.length > 0) {
        leaves.push(node);
      }
      continue;
    }
    for (let index = node.children.length - 1; index >= 0; index--) {
      stack.push(node.children[index]!);
    }
  }
};

const collectSliceLeaves = (
  node: RopeNode,
  start: number,
  end: number,
  nodeStart: number,
  output: LeafNode[],
): void => {
  counters.nodeVisits++;
  const nodeEnd = nodeStart + node.length;
  if (end <= nodeStart || start >= nodeEnd) {
    return;
  }
  if (start <= nodeStart && end >= nodeEnd) {
    appendLeaves(node, output);
    return;
  }
  if (node.kind === "leaf") {
    const retained = node.text.slice(
      Math.max(0, start - nodeStart),
      Math.min(node.length, end - nodeStart),
    );
    if (retained.length > 0) {
      output.push(leaf(retained, !node.hasSurrogateCodeUnits));
    }
    return;
  }
  let childStart = nodeStart;
  for (const child of node.children) {
    collectSliceLeaves(child, start, end, childStart, output);
    childStart += child.length;
    if (childStart >= end) {
      break;
    }
  }
};

const collectSlice = (
  node: RopeNode,
  start: number,
  end: number,
  nodeStart: number,
  output: string[],
): void => {
  counters.nodeVisits++;
  const nodeEnd = nodeStart + node.length;
  if (end <= nodeStart || start >= nodeEnd) {
    return;
  }
  if (node.kind === "leaf") {
    output.push(
      node.text.slice(
        Math.max(0, start - nodeStart),
        Math.min(node.length, end - nodeStart),
      ),
    );
    return;
  }
  let childStart = nodeStart;
  for (const child of node.children) {
    collectSlice(child, start, end, childStart, output);
    childStart += child.length;
    if (childStart >= end) {
      break;
    }
  }
};

const lowerBound = (values: ReadonlyArray<number>, target: number): number => {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (values[middle]! < target) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
};

const assertIndex = (
  index: number,
  length: number,
  allowEnd: boolean,
): void => {
  const max = allowEnd ? length : length - 1;
  if (!Number.isSafeInteger(index) || index < 0 || index > max) {
    throw new Error(`Invalid rope index ${index} for length ${length}`);
  }
};

const assertRange = (index: number, length: number, total: number): void => {
  if (
    !Number.isSafeInteger(index) ||
    !Number.isSafeInteger(length) ||
    index < 0 ||
    length < 0 ||
    index + length > total
  ) {
    throw new Error(
      `Invalid rope delete range [${index}, ${index + length}) for length ${total}`,
    );
  }
};

const assertSlice = (start: number, end: number, total: number): void => {
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start ||
    end > total
  ) {
    throw new Error(
      `Invalid rope slice [${start}, ${end}) for length ${total}`,
    );
  }
};

const assertLeafRange = (
  start: number,
  end: number,
  leafCount: number,
): void => {
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start ||
    end > leafCount
  ) {
    throw new Error(
      `Invalid rope leaf range [${start}, ${end}) for ${leafCount} leaves`,
    );
  }
};
