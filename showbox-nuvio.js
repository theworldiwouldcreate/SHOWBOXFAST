const CF_BLOCK_TTL_MS = 2 * 60 * 1000;
const RESULT_CACHE_TTL_MS = 60 * 1000;
const DEFAULT_TIMEOUT_MS = 4500;

// Set your ShowBox/FebBox UI cookie here when needed (keep out of public repos)
const SHOWBOX_UI_COOKIE = "eyJ0eXAiOiJKV1QiLCJhbGciOiJIUzI1NiJ9.eyJpYXQiOjE3ODgzNzE5OTQsIm5iZiI6MTc4ODM3MTk5NCwiZXhwIjoxODE5NDc2MDE0LCJkYXRhIjp7InVpZCI6MjEyNDMwOSwidG9rZW4iOiI5YWUwOTg0NDI2YTI3M2U5MmIwZDI1OGZlMWQzNjliMiJ9fQ.71oqn8e1o-VjLlPXjl6HIgMJpQzqWBue2VBAvnNZ2aI";

// Set your actual ShowBox/FebBox endpoint or Worker URL template(s) here.
// Supported placeholders: {imdbId}, {tmdbId}, {title}, {type}, {season}, {episode}
const PROVIDER_ENDPOINTS = [
  // Example: "https://your-worker.workers.dev/stream?imdb={imdbId}&type={type}&s={season}&e={episode}"
];

const cfBlockedHosts = new Map();
const responseCache = new Map();

const manifest = {
  id: "custom.showbox.nuvio",
  name: "Custom ShowBox",
  version: "1.0.0",
  description: "Nuvio stream plugin with timeout, Cloudflare challenge guard, and caching",
  types: ["movie", "series"],
};

class CloudflareChallengeError extends Error {
  constructor(url, rayId, status) {
    super(`Cloudflare challenge on ${url} (status=${status}, ray=${rayId || "none"})`);
    this.name = "CloudflareChallengeError";
    this.rayId = rayId;
    this.status = status;
  }
}

function getHostname(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

function isCloudflareChallenge(res, bodyText = "") {
  const mitigated = (res.headers.get("cf-mitigated") || "").toLowerCase();
  if (mitigated === "challenge") return true;

  const contentType = (res.headers.get("content-type") || "").toLowerCase();
  const sample = bodyText.slice(0, 2000).toLowerCase();

  const hasChallengeMarkers =
    sample.includes("just a moment...") ||
    sample.includes("checking your browser") ||
    sample.includes("/cdn-cgi/challenge-platform/") ||
    sample.includes("cf_chl_opt");

  return (
    (res.status === 403 || res.status === 503) &&
    contentType.includes("text/html") &&
    hasChallengeMarkers
  );
}

function buildHeaders(extraHeaders = {}) {
  const headers = {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    Accept: "application/json, text/plain, */*",
    ...extraHeaders,
  };

  if (SHOWBOX_UI_COOKIE && !headers.Cookie && !headers.cookie) {
    headers.Cookie = `ui=${SHOWBOX_UI_COOKIE}`;
  }

  return headers;
}

async function fetchWithCfGuard(url, options = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const host = getHostname(url);
  const blockedUntil = cfBlockedHosts.get(host) || 0;
  if (Date.now() < blockedUntil) {
    throw new CloudflareChallengeError(url, "cached-block", 403);
  }

  const method = (options.method || "GET").toUpperCase();
  const cacheKey = `${method}:${url}`;
  const cached = responseCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.value;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(url, {
      ...options,
      method,
      signal: controller.signal,
      headers: buildHeaders(options.headers || {}),
    });

    const text = await res.text();
    const rayId = res.headers.get("cf-ray");

    if (isCloudflareChallenge(res, text)) {
      cfBlockedHosts.set(host, Date.now() + CF_BLOCK_TTL_MS);
      throw new CloudflareChallengeError(url, rayId, res.status);
    }

    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${url}`);
    }

    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    const parsed = contentType.includes("application/json") ? JSON.parse(text) : text;

    responseCache.set(cacheKey, {
      value: parsed,
      expiresAt: Date.now() + RESULT_CACHE_TTL_MS,
    });

    return parsed;
  } finally {
    clearTimeout(timer);
  }
}

function buildEndpointUrl(template, meta = {}) {
  const replacements = {
    "{imdbId}": encodeURIComponent(meta.imdbId || ""),
    "{tmdbId}": encodeURIComponent(meta.tmdbId || ""),
    "{title}": encodeURIComponent(meta.title || meta.name || ""),
    "{type}": encodeURIComponent(meta.type || "movie"),
    "{season}": encodeURIComponent(meta.season ?? ""),
    "{episode}": encodeURIComponent(meta.episode ?? ""),
  };

  let built = template;
  for (const [key, val] of Object.entries(replacements)) {
    built = built.replaceAll(key, val);
  }
  return built;
}

function normalizeStreams(rawData) {
  const list = Array.isArray(rawData)
    ? rawData
    : Array.isArray(rawData?.streams)
    ? rawData.streams
    : [];

  return list
    .filter((item) => item && typeof item.url === "string" && item.url.length > 0)
    .map((item) => ({
      name: item.name || "ShowBox",
      title: item.title || item.quality || item.label || "Stream",
      url: item.url,
      behaviorHints: item.behaviorHints || undefined,
    }));
}

async function getStreams(meta = {}) {
  for (const template of PROVIDER_ENDPOINTS) {
    if (!template || template.includes("example-")) continue;

    const url = buildEndpointUrl(template, meta);
    try {
      const data = await fetchWithCfGuard(url, {}, DEFAULT_TIMEOUT_MS);
      const streams = normalizeStreams(data);
      if (streams.length > 0) {
        return streams;
      }
    } catch (err) {
      if (err instanceof CloudflareChallengeError || err.name === "AbortError") {
        continue;
      }
    }
  }

  return [];
}

if (typeof globalThis !== "undefined") {
  globalThis.manifest = manifest;
  globalThis.getStreams = getStreams;
  globalThis.fetchWithCfGuard = fetchWithCfGuard;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    manifest,
    getStreams,
    fetchWithCfGuard,
  };
}
