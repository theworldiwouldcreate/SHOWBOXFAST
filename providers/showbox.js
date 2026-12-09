const CF_BLOCK_TTL_MS = 2 * 60 * 1000;
const RESULT_CACHE_TTL_MS = 60 * 1000;
const DEFAULT_TIMEOUT_MS = 4500;

// Optional fallback if Nuvio settings aren't used; leave blank when using Nuvio settings UI
const FALLBACK_UI_COOKIE = "eyJ0eXAiOiJKV1QiLCJhbGciOiJIUzI1NiJ9.eyJpYXQiOjE3ODgzNzE5OTQsIm5iZiI6MTc4ODM3MTk5NCwiZXhwIjoxODE5NDc2MDE0LCJkYXRhIjp7InVpZCI6MjEyNDMwOSwidG9rZW4iOiI5YWUwOTg0NDI2YTI3M2U5MmIwZDI1OGZlMWQzNjliMiJ9fQ.71oqn8e1o-VjLlPXjl6HIgMJpQzqWBue2VBAvnNZ2aI";

// Point this to your CachedBox / FebShowBox Worker URL
const WORKER_BASE_URL = "https://cachedbox.theworldiwouldcreate.workers.dev";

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
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        Accept: "application/json, text/plain, */*",
        ...(options.headers || {}),
      },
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

async function getStreams(tmdbId, mediaType, season, episode, config = {}) {
  const uiCookie = (config.uiCookie || FALLBACK_UI_COOKIE || "").trim();
  const normalizedType = mediaType === "tv" || mediaType === "series" ? "series" : "movie";
  const streamId =
    normalizedType === "series"
      ? `tmdb:${tmdbId}:${season || 1}:${episode || 1}`
      : `tmdb:${tmdbId}`;

  const base = WORKER_BASE_URL.replace(/\/+$/, "");
  const endpoint = `${base}/stream/${normalizedType}/${encodeURIComponent(streamId)}.json`;

  try {
    const data = await fetchWithCfGuard(
      endpoint,
      {
        headers: uiCookie ? { Cookie: `ui=${uiCookie}`, "x-febbox-cookie": uiCookie } : {},
      },
      DEFAULT_TIMEOUT_MS
    );

    const rawStreams = Array.isArray(data?.streams) ? data.streams : [];
    return rawStreams
      .filter((s) => s && s.url)
      .map((s) => ({
        name: s.name || "ShowBox Fast",
        title: s.title || "Stream",
        url: s.url,
        quality: s.quality || "",
        headers: s.behaviorHints?.proxyHeaders?.request || {},
      }));
  } catch (err) {
    if (err instanceof CloudflareChallengeError || err.name === "AbortError") {
      return [];
    }
    return [];
  }
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { getStreams };
}
