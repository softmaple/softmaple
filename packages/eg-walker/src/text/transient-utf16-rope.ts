import {
  containsUtf16SurrogateCodeUnit,
  PersistentUtf16Rope,
  UTF16_ROPE_MIN_LEAF,
  type Utf16RopeAssembler,
} from "./persistent-utf16-rope";

interface RopePiece {
  readonly kind: "rope";
  readonly rope: PersistentUtf16Rope;
  readonly start: number;
  readonly end: number;
  readonly hasSurrogateCodeUnits: boolean;
}

interface TextPiece {
  readonly kind: "text";
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly hasSurrogateCodeUnits: boolean;
}

type Piece = RopePiece | TextPiece;

class PieceNode {
  left: PieceNode | null = null;
  right: PieceNode | null = null;
  piece: Piece;
  totalLength: number;
  hasSurrogateCodeUnits: boolean;

  constructor(
    piece: Piece,
    readonly priority: number,
  ) {
    this.piece = piece;
    this.totalLength = pieceLength(piece);
    this.hasSurrogateCodeUnits = piece.hasSurrogateCodeUnits;
  }
}

/**
 * Mutable one-shot editor used while replaying a checkpoint-free linear span.
 *
 * The editor stores inserted text and immutable source-rope ranges in an
 * implicit treap. Edits mutate only this temporary index. `finish()` freezes
 * the result into a normal persistent rope, donating long source ranges by
 * leaf identity and compacting short fragments into fresh target-sized leaves.
 */
export class TransientUtf16RopeEditor {
  private root: PieceNode | null;
  private finished: PersistentUtf16Rope | null = null;
  private dirty = false;
  private priorityState = 0x9e3779b9;
  private splitLeft: PieceNode | null = null;
  private splitRight: PieceNode | null = null;
  private pendingIndex = -1;
  private pendingText = "";
  private pendingHasSurrogates = false;

  constructor(private readonly base: PersistentUtf16Rope) {
    this.root =
      base.length === 0
        ? null
        : this.createNode({
            kind: "rope",
            rope: base,
            start: 0,
            end: base.length,
            // Conservative for a sliced range. A false positive only keeps a
            // caller's UTF-16 boundary check enabled.
            hasSurrogateCodeUnits: base.hasSurrogateCodeUnits,
          });
  }

  get length(): number {
    return this.finished !== null
      ? this.finished.length
      : nodeLength(this.root) + this.pendingText.length;
  }

  get hasSurrogateCodeUnits(): boolean {
    if (this.finished !== null) {
      return this.finished.hasSurrogateCodeUnits;
    }
    return (
      (this.root?.hasSurrogateCodeUnits ?? false) || this.pendingHasSurrogates
    );
  }

  codeUnitAt(index: number): number | undefined {
    const totalLength = this.length;
    if (!isNonNegativeSafeInteger(index) || index >= totalLength) {
      return undefined;
    }
    if (this.finished !== null) {
      return this.finished.codeUnitAt(index);
    }

    let offset = index;
    const pendingIndex = this.pendingIndex;
    if (pendingIndex !== -1 && offset >= pendingIndex) {
      const local = offset - pendingIndex;
      const pendingLength = this.pendingText.length;
      if (local < pendingLength) {
        return this.pendingText.charCodeAt(local);
      }
      offset -= pendingLength;
    }

    let node = this.root;
    while (node !== null) {
      const leftLength = nodeLength(node.left);
      if (offset < leftLength) {
        node = node.left;
        continue;
      }
      const ownLength = pieceLength(node.piece);
      if (offset < leftLength + ownLength) {
        const pieceOffset = node.piece.start + offset - leftLength;
        return node.piece.kind === "rope"
          ? node.piece.rope.codeUnitAt(pieceOffset)
          : node.piece.text.charCodeAt(pieceOffset);
      }
      offset -= leftLength + ownLength;
      node = node.right;
    }
    return undefined;
  }

  insert(index: number, text: string): void {
    this.assertOpen();
    assertIndex(index, this.length, true);
    if (text.length === 0) {
      return;
    }

    const pendingIndex = this.pendingIndex;
    if (
      pendingIndex !== -1 &&
      index === pendingIndex + this.pendingText.length
    ) {
      this.pendingText += text;
      if (!this.pendingHasSurrogates && containsUtf16SurrogateCodeUnit(text)) {
        this.pendingHasSurrogates = true;
      }
      return;
    }

    this.flushPendingInsert();
    this.pendingIndex = index;
    this.pendingText = text;
    this.pendingHasSurrogates = containsUtf16SurrogateCodeUnit(text);
    this.dirty = true;
  }

  delete(index: number, length: number): void {
    this.assertOpen();
    assertRange(index, length, this.length);
    if (length === 0) {
      return;
    }

    const pendingIndex = this.pendingIndex;
    if (
      pendingIndex !== -1 &&
      index >= pendingIndex &&
      index + length <= pendingIndex + this.pendingText.length
    ) {
      const localStart = index - pendingIndex;
      const localEnd = localStart + length;
      if (localEnd === this.pendingText.length) {
        this.pendingText = this.pendingText.slice(0, localStart);
      } else {
        this.pendingText =
          this.pendingText.slice(0, localStart) +
          this.pendingText.slice(localEnd);
      }
      if (this.pendingText.length === 0) {
        this.pendingIndex = -1;
        this.pendingHasSurrogates = false;
      } else if (this.pendingHasSurrogates) {
        this.pendingHasSurrogates = containsUtf16SurrogateCodeUnit(
          this.pendingText,
        );
      }
      return;
    }

    this.flushPendingInsert();
    this.splitIntoScratch(this.root, index);
    const left = this.splitLeft;
    const suffix = this.splitRight;
    this.splitIntoScratch(suffix, length);
    const right = this.splitRight;
    this.splitLeft = null;
    this.splitRight = null;
    this.root = mergeNodes(left, right);
    this.dirty = true;
  }

  /** Freeze once; repeated reads return the same persistent rope root. */
  finish(): PersistentUtf16Rope {
    if (this.finished !== null) {
      return this.finished;
    }
    if (!this.dirty) {
      this.finished = this.base;
      this.root = null;
      return this.finished;
    }

    this.flushPendingInsert();
    this.finished = PersistentUtf16Rope.assemble((assembler) => {
      this.appendPieces(assembler);
    });
    this.root = null;
    return this.finished;
  }

  private assertOpen(): void {
    if (this.finished !== null) {
      throw new Error("Cannot edit a finished transient UTF-16 rope");
    }
  }

  private flushPendingInsert(): void {
    const index = this.pendingIndex;
    if (index === -1) {
      return;
    }
    const text = this.pendingText;
    const hasSurrogateCodeUnits = this.pendingHasSurrogates;
    this.pendingIndex = -1;
    this.pendingText = "";
    this.pendingHasSurrogates = false;

    this.splitIntoScratch(this.root, index);
    const left = this.splitLeft;
    const right = this.splitRight;
    this.splitLeft = null;
    this.splitRight = null;
    const inserted = this.createNode({
      kind: "text",
      text,
      start: 0,
      end: text.length,
      hasSurrogateCodeUnits,
    });
    this.root = mergeNodes(mergeNodes(left, inserted), right);
  }

  private nextPriority(): number {
    let state = this.priorityState;
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    this.priorityState = state >>> 0;
    return this.priorityState;
  }

  private createNode(piece: Piece): PieceNode {
    return new PieceNode(piece, this.nextPriority());
  }

  private splitIntoScratch(root: PieceNode | null, index: number): void {
    if (root === null) {
      this.splitLeft = null;
      this.splitRight = null;
      return;
    }

    const leftLength = nodeLength(root.left);
    const ownLength = pieceLength(root.piece);
    if (index < leftLength) {
      this.splitIntoScratch(root.left, index);
      root.left = this.splitRight;
      this.splitRight = updateNode(root);
      return;
    }
    if (index > leftLength + ownLength) {
      this.splitIntoScratch(root.right, index - leftLength - ownLength);
      root.right = this.splitLeft;
      this.splitLeft = updateNode(root);
      return;
    }
    if (index === leftLength) {
      this.splitLeft = root.left;
      root.left = null;
      this.splitRight = updateNode(root);
      return;
    }
    if (index === leftLength + ownLength) {
      this.splitRight = root.right;
      root.right = null;
      this.splitLeft = updateNode(root);
      return;
    }

    const localIndex = index - leftLength;
    const originalPiece = root.piece;
    const originalRight = root.right;
    root.piece = slicePiece(originalPiece, 0, localIndex);
    root.right = null;
    const rightPiece = this.createNode(
      slicePiece(originalPiece, localIndex, ownLength),
    );
    this.splitLeft = updateNode(root);
    this.splitRight = mergeNodes(rightPiece, originalRight);
  }

  private appendPieces(assembler: Utf16RopeAssembler): void {
    const pieces: Piece[] = [];
    const stack: PieceNode[] = [];
    let current = this.root;
    while (current !== null || stack.length > 0) {
      while (current !== null) {
        stack.push(current);
        current = current.left;
      }
      current = stack.pop()!;
      const previous = pieces[pieces.length - 1];
      const combined =
        previous === undefined
          ? null
          : combineAdjacentPieces(previous, current.piece);
      if (combined === null) {
        pieces.push(current.piece);
      } else {
        pieces[pieces.length - 1] = combined;
      }
      current = current.right;
    }

    const boundariesByRope = new Map<
      PersistentUtf16Rope,
      ReadonlyArray<number>
    >();
    for (let index = 0; index < pieces.length; index++) {
      appendCompactedPiece(
        assembler,
        pieces[index]!,
        index > 0,
        index + 1 < pieces.length,
        boundariesByRope,
      );
    }
  }
}

const pieceLength = (piece: Piece): number => piece.end - piece.start;

const nodeLength = (node: PieceNode | null): number =>
  node === null ? 0 : node.totalLength;

const updateNode = (node: PieceNode): PieceNode => {
  const left = node.left;
  const right = node.right;
  node.totalLength =
    (left === null ? 0 : left.totalLength) +
    (node.piece.end - node.piece.start) +
    (right === null ? 0 : right.totalLength);
  node.hasSurrogateCodeUnits =
    (left !== null && left.hasSurrogateCodeUnits) ||
    node.piece.hasSurrogateCodeUnits ||
    (right !== null && right.hasSurrogateCodeUnits);
  return node;
};

const mergeNodes = (
  left: PieceNode | null,
  right: PieceNode | null,
): PieceNode | null => {
  if (left === null) {
    return right;
  }
  if (right === null) {
    return left;
  }
  if (left.priority <= right.priority) {
    left.right = mergeNodes(left.right, right);
    return updateNode(left);
  }
  right.left = mergeNodes(left, right.left);
  return updateNode(right);
};

const slicePiece = (piece: Piece, start: number, end: number): Piece => {
  if (piece.kind === "rope") {
    return {
      kind: "rope",
      rope: piece.rope,
      start: piece.start + start,
      end: piece.start + end,
      hasSurrogateCodeUnits: piece.hasSurrogateCodeUnits,
    };
  }
  return {
    kind: "text",
    text: piece.text,
    start: piece.start + start,
    end: piece.start + end,
    hasSurrogateCodeUnits: piece.hasSurrogateCodeUnits,
  };
};

const combineAdjacentPieces = (left: Piece, right: Piece): Piece | null => {
  if (
    left.kind === "rope" &&
    right.kind === "rope" &&
    left.rope === right.rope &&
    left.end === right.start
  ) {
    return {
      kind: "rope",
      rope: left.rope,
      start: left.start,
      end: right.end,
      hasSurrogateCodeUnits:
        left.hasSurrogateCodeUnits || right.hasSurrogateCodeUnits,
    };
  }
  if (
    left.kind === "text" &&
    right.kind === "text" &&
    left.text === right.text &&
    left.end === right.start
  ) {
    return {
      kind: "text",
      text: left.text,
      start: left.start,
      end: right.end,
      hasSurrogateCodeUnits:
        left.hasSurrogateCodeUnits || right.hasSurrogateCodeUnits,
    };
  }
  return null;
};

const appendCompactedPiece = (
  assembler: Utf16RopeAssembler,
  piece: Piece,
  hasLeftSeam: boolean,
  hasRightSeam: boolean,
  boundariesByRope: Map<PersistentUtf16Rope, ReadonlyArray<number>>,
): void => {
  if (piece.kind === "text") {
    assembler.appendText(
      piece.start === 0 && piece.end === piece.text.length
        ? piece.text
        : piece.text.slice(piece.start, piece.end),
    );
    return;
  }
  if (pieceLength(piece) < UTF16_ROPE_MIN_LEAF) {
    assembler.appendText(piece.rope.slice(piece.start, piece.end));
    return;
  }

  let boundaries = boundariesByRope.get(piece.rope);
  if (boundaries === undefined) {
    boundaries = piece.rope.getLeafBoundaries();
    boundariesByRope.set(piece.rope, boundaries);
  }

  let sharedStartIndex = lowerBound(boundaries, piece.start);
  let sharedEndIndex = upperBound(boundaries, piece.end) - 1;
  if (sharedStartIndex >= sharedEndIndex) {
    assembler.appendText(piece.rope.slice(piece.start, piece.end));
    return;
  }

  // Copy the source leaf on each edited seam into the assembler's pending
  // text. Adjacent seam windows then coalesce and are re-chunked together,
  // while exact interior leaf ranges still retain identity.
  const hasPartialLeft = boundaries[sharedStartIndex] !== piece.start;
  const hasPartialRight = boundaries[sharedEndIndex] !== piece.end;
  if (hasLeftSeam || hasPartialLeft) {
    sharedStartIndex++;
  }
  if (sharedStartIndex < sharedEndIndex && (hasRightSeam || hasPartialRight)) {
    sharedEndIndex--;
  }

  const sharedStart = boundaries[sharedStartIndex]!;
  const sharedEnd = boundaries[sharedEndIndex]!;
  if (piece.start < sharedStart) {
    assembler.appendText(piece.rope.slice(piece.start, sharedStart));
  }
  if (sharedStart < sharedEnd) {
    assembler.appendLeafRange(piece.rope, sharedStartIndex, sharedEndIndex);
  }
  if (sharedEnd < piece.end) {
    assembler.appendText(piece.rope.slice(sharedEnd, piece.end));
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

const upperBound = (values: ReadonlyArray<number>, target: number): number => {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (values[middle]! <= target) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
};

const isNonNegativeSafeInteger = (value: number): boolean =>
  ((value | 0) === value && value >= 0) ||
  (Number.isSafeInteger(value) && value >= 0);

const assertIndex = (
  index: number,
  length: number,
  allowEnd: boolean,
): void => {
  const max = allowEnd ? length : length - 1;
  if (!isNonNegativeSafeInteger(index) || index > max) {
    throw new Error(
      `Invalid transient rope index ${index} for length ${length}`,
    );
  }
};

const assertRange = (index: number, length: number, total: number): void => {
  if (
    !isNonNegativeSafeInteger(index) ||
    !isNonNegativeSafeInteger(length) ||
    index + length > total
  ) {
    throw new Error(
      `Invalid transient rope delete range [${index}, ${index + length}) for length ${total}`,
    );
  }
};
