function normalizeLetter(letter) {
  if (letter == null) return null;
  const value = String(letter).trim();
  if (value === "#") return "#";
  const upper = value.toUpperCase();
  return /^[A-Z]$/.test(upper) ? upper : null;
}

function getAllTerms(glossaryCache) {
  return Object.keys(glossaryCache || {})
    .sort()
    .flatMap((letter) => (Array.isArray(glossaryCache[letter]) ? glossaryCache[letter] : []));
}

function getTermsByLetter(glossaryCache, letter) {
  const key = normalizeLetter(letter);
  if (!key) return [];
  if (key === "#") return getAllTerms(glossaryCache);
  return Array.isArray(glossaryCache?.[key]) ? glossaryCache[key] : [];
}

function normalizeRelatedTerms(value) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter(Boolean);
  }
  if (typeof value === "string" && value.trim()) {
    return value.split(",").map((item) => item.trim()).filter(Boolean);
  }
  return [];
}

function searchGlossary(glossaryCache, query) {
  const needle = String(query || "").trim().toLowerCase();
  if (needle.length < 2) return [];

  return getAllTerms(glossaryCache).filter((item) => {
    const haystack = [
      item?.term,
      item?.definition,
      item?.category,
      item?.pronunciation,
      ...(normalizeRelatedTerms(item?.relatedTerms)),
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return haystack.includes(needle);
  });
}

module.exports = {
  normalizeLetter,
  getAllTerms,
  getTermsByLetter,
  normalizeRelatedTerms,
  searchGlossary,
};
