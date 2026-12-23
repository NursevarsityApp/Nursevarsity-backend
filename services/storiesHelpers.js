function stripHtmlOnce(raw) {
  return String(raw)
    .replace(/<[^>]*$/g, " ")
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, " ")
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([\da-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\s+/g, " ")
    .trim();
}

function stripHtml(raw) {
  if (raw == null) return "";
  const source = String(raw);
  let text = stripHtmlOnce(source);
  if (/style\s*=|font-family/i.test(text)) {
    const lastTagEnd = source.lastIndexOf(">");
    text = lastTagEnd >= 0 ? stripHtmlOnce(source.slice(lastTagEnd + 1)) : "";
  }
  return text;
}

function buildExcerpt(content, maxLength = 200) {
  return stripHtml(content).slice(0, maxLength);
}

function sortStoriesNewestFirst(stories) {
  return [...(stories || [])].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
  );
}

async function scanAll(dynamodb, params) {
  const items = [];
  let lastKey;
  do {
    const scanParams = { ...params };
    if (lastKey) scanParams.ExclusiveStartKey = lastKey;
    const result = await dynamodb.scan(scanParams).promise();
    items.push(...(result.Items || []));
    lastKey = result.LastEvaluatedKey;
  } while (lastKey);
  return items;
}

function createStoriesCache(ttlMs = 60_000) {
  let cached = null;
  let savedAt = 0;

  return {
    get() {
      if (!cached || Date.now() - savedAt > ttlMs) return null;
      return cached;
    },
    set(stories) {
      cached = stories;
      savedAt = Date.now();
    },
    clear() {
      cached = null;
      savedAt = 0;
    },
  };
}

module.exports = {
  stripHtml,
  buildExcerpt,
  sortStoriesNewestFirst,
  scanAll,
  createStoriesCache,
};
