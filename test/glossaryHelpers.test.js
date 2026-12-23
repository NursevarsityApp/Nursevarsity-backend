const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const glossaryCache = require("../data/medical_glossary.json");
const {
  normalizeLetter,
  getTermsByLetter,
  searchGlossary,
  normalizeRelatedTerms,
} = require("../services/glossaryHelpers");

describe("glossaryHelpers", () => {
  it("normalizes letters and the all-terms key", () => {
    assert.equal(normalizeLetter("a"), "A");
    assert.equal(normalizeLetter("#"), "#");
    assert.equal(normalizeLetter("12"), null);
  });

  it("returns letter terms and the full glossary", () => {
    const aTerms = getTermsByLetter(glossaryCache, "A");
    assert.ok(aTerms.length > 0);
    assert.equal(aTerms[0].term, "Anatomy");
    assert.equal(getTermsByLetter(glossaryCache, "#").length >= aTerms.length, true);
    assert.deepEqual(getTermsByLetter(glossaryCache, "??"), []);
  });

  it("searches local glossary terms without Gemini", () => {
    const results = searchGlossary(glossaryCache, "anatomy");
    assert.ok(results.some((item) => item.term === "Anatomy"));
    assert.deepEqual(searchGlossary(glossaryCache, "x"), []);
  });

  it("normalizes related terms from arrays or strings", () => {
    assert.deepEqual(normalizeRelatedTerms(["A", " B "]), ["A", "B"]);
    assert.deepEqual(normalizeRelatedTerms("Boil, Carbuncle"), ["Boil", "Carbuncle"]);
  });
});
