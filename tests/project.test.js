"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { mergeShots } = require("../public/project.js");

const shot = (id, videoUrl = null) => ({ id, url: id + ".png", videoUrl });
const a = shot("A"), b = shot("B"), c = shot("C");

test("editing a clip preserves another tab's reorder and insertion", () => {
  const animated = shot("A", "take.mp4");
  assert.deepEqual(mergeShots([b, c, a], [a, b], [animated, b]), [b, c, animated]);
});

test("reordering keeps concurrent clips and leaves unrelated shots in place", () => {
  const updated = shot("B", "take.mp4");
  assert.deepEqual(mergeShots([a, c, updated], [a, b], [b, a]), [updated, c, a]);
});

test("adding or clearing shots merges with other tabs without resurrecting deleted shots", () => {
  assert.deepEqual(mergeShots([c], [a], [a, b]), [c, b]);
  assert.deepEqual(mergeShots([a, c, b], [a, b], []), [c]);
  assert.deepEqual(mergeShots([a, b], [a], [a, b]), [a, b]);
  assert.deepEqual(mergeShots([a, b], [a, b], [a, c, b]), [a, c, b]);
});
