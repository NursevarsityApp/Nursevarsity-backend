const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  stripHtml,
  buildExcerpt,
  sortStoriesNewestFirst,
  createStoriesCache,
} = require("../services/storiesHelpers");

describe("storiesHelpers", () => {
  it("strips complete and truncated HTML from card text", () => {
    assert.equal(stripHtml("<p>Hello <strong>nurse</strong></p>"), "Hello nurse");
    assert.equal(
      stripHtml('<h5 style="font-family: "Google Sans", Arial">Service Food Donation'),
      "Service Food Donation",
    );
    assert.equal(stripHtml('<h5 style="font-family: "Google Sans'), "");
  });

  it("builds a plain-text excerpt", () => {
    assert.equal(buildExcerpt("<p>Combat hunger and malnutrition.</p>", 12), "Combat hunge");
  });

  it("sorts stories newest first and caches them briefly", () => {
    const sorted = sortStoriesNewestFirst([
      { storyId: "old", createdAt: "2026-01-01T00:00:00.000Z" },
      { storyId: "new", createdAt: "2026-03-01T00:00:00.000Z" },
    ]);
    assert.equal(sorted[0].storyId, "new");

    const cache = createStoriesCache(60_000);
    cache.set(sorted);
    assert.equal(cache.get()[0].storyId, "new");
    cache.clear();
    assert.equal(cache.get(), null);
  });
});
