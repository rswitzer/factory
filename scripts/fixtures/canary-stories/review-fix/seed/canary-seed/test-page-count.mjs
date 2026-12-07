import assert from "node:assert/strict";
import { test } from "node:test";
import { pageCount } from "./page-count.mjs";

test("pageCount: a partly filled last page counts", () => {
  assert.equal(pageCount(11, 10), 2);
  assert.equal(pageCount(25, 10), 3);
});
