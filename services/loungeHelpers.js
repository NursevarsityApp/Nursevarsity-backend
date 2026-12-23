function parseExclusiveStartKey(lastKey) {
  if (lastKey == null || lastKey === "") return null;
  if (typeof lastKey === "object") return lastKey;
  if (typeof lastKey !== "string") return null;
  try {
    const parsed = JSON.parse(lastKey);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function serializeLastKey(lastKey) {
  if (!lastKey) return null;
  if (typeof lastKey === "string") return lastKey;
  try {
    return JSON.stringify(lastKey);
  } catch {
    return null;
  }
}

function uniqueIds(ids) {
  return [...new Set((Array.isArray(ids) ? ids : []).map((id) => String(id)).filter(Boolean))];
}

function chunkArray(items, size = 100) {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

module.exports = {
  parseExclusiveStartKey,
  serializeLastKey,
  uniqueIds,
  chunkArray,
};
