import { describe, expect, it } from "vitest";

import { OPERATION_TYPE } from "../constants/operation-types";
import {
  finalizeOperationRuns,
  reconstructTextLengths,
} from "../graph/columnar-codec/types";
import { deleteText, spliceText } from "../engine/internals/text-utils";

describe("columnar codec type helpers", () => {
  it("reconstructs insert text lengths and skips delete runs", () => {
    const textLengths = reconstructTextLengths(
      [
        {
          type: OPERATION_TYPE.INSERT,
          startIndex: 0,
          startEventOffset: 0,
          length: 2,
          textLength: 3,
        },
        {
          type: OPERATION_TYPE.DELETE,
          startIndex: 1,
          startEventOffset: 2,
          length: 1,
        },
      ],
      [1, 2, 3],
    );
    expect(textLengths).toEqual([1, 2, 0]);
  });

  it("finalizes partial operation runs for inserts and deletes", () => {
    expect(
      finalizeOperationRuns(
        [
          {
            type: OPERATION_TYPE.INSERT,
            startEventOffset: 0,
            length: 2,
          },
          {
            type: OPERATION_TYPE.DELETE,
            startEventOffset: 2,
            length: 1,
          },
        ],
        [0, 1, 0],
        [1, 2, 3],
      ),
    ).toEqual([
      {
        type: OPERATION_TYPE.INSERT,
        startEventOffset: 0,
        length: 2,
        startIndex: 0,
        textLength: 3,
      },
      {
        type: OPERATION_TYPE.DELETE,
        startEventOffset: 2,
        length: 1,
        startIndex: 0,
        textLength: undefined,
      },
    ]);
  });
});

describe("text-utils", () => {
  it("splices and deletes by index", () => {
    expect(spliceText("ac", 1, "b")).toBe("abc");
    expect(deleteText("abcd", 1, 2)).toBe("ad");
  });
});
