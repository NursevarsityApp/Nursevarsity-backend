const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  parseExclusiveStartKey,
  serializeLastKey,
  uniqueIds,
  chunkArray,
} = require("../services/loungeHelpers");

describe("loungeHelpers", () => {
  it("parses string and object pagination keys", () => {
    const key = { feedType: "GLOBAL", createdAt: 1, postId: "p1" };
    assert.deepEqual(parseExclusiveStartKey(JSON.stringify(key)), key);
    assert.deepEqual(parseExclusiveStartKey(key), key);
    assert.equal(parseExclusiveStartKey("not-json"), null);
    assert.equal(parseExclusiveStartKey(""), null);
  });

  it("serializes last keys for clients", () => {
    const key = { feedType: "GLOBAL", postId: "p1" };
    assert.equal(serializeLastKey(key), JSON.stringify(key));
    assert.equal(serializeLastKey(null), null);
  });

  it("deduplicates ids and chunks batch keys", () => {
    assert.deepEqual(uniqueIds(["a", "a", "", "b"]), ["a", "b"]);
    assert.deepEqual(chunkArray([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  });
});
