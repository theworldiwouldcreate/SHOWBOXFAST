const CF_BLOCK_TTL_MS = 2 * 60 * 1000;     // Skip a CF-challenged host for 2 minutes
const RESULT_CACHE_TTL_MS = 60 * 1000; // Cache identical lookups for 60 seconds
const DEFAULT_TIMEOUT_MS = 4500;       // Fail fast after 4.5s if an endpoint stalls

// TODO: Put your ShowBox/FebBox session token here (do NOT commit real secrets to public repos)
const SHOWBOX_UI_COOKIE = "";

const cfBlockedHosts = new Map();
const responseCache = new Map();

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

function normalizeStreams(rawData) {
  if (!rawData || !Array.isArray(rawData.streams)) return [];
  return rawData.streams
    .filter((item) => item && item.url)
    .map((item) => ({
      name: item.name || "ShowBox",
      title: item.title || item.quality || "Stream",
      url: item.url,
    }));
}

async function getStreams(meta = {}) {
  // TODO: Replace these placeholder URLs with your real ShowBox/FebBox endpoint URLs
  const endpoints = [
    meta.imdbId
      ? `https://example-primary.host/api?imdb=${encodeURIComponent(meta.imdbId)}`
      : null,
    meta.title
      ? `https://example-fallback.host/api?title=${encodeURIComponent(meta.title)}`
      : null,
  ].filter(Boolean);

  for (const endpoint of endpoints) {
    try {
      const data = await fetchWithCfGuard(endpoint, {}, 4000);
      const streams = normalizeStreams(data);
      if (streams.length > 0) {
        return streams;
      }
    } catch (err) {
      if (err instanceof CloudflareChallengeError || err.name === "AbortError") {
        continue;
      }
      // Other network or parse errors also move on to the next endpoint
    }
  }

  return [];
}

if (typeof globalThis !== "undefined") {
  globalThis.getStreams = getStreams;
  globalThis.fetchWithCfGuard = fetchWithCfGuard;
}
