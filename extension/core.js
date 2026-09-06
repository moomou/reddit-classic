"use strict";

(function initCore(root, factory) {
  const api = factory();

  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.RedditClassicCore = api;
  }
})(typeof globalThis === "object" ? globalThis : this, function createCore() {
  const REDDIT_ORIGIN = "https://www.reddit.com";
  const SUBREDDIT_PATTERN = /^[A-Za-z0-9_]{2,21}$/;
  const POST_ID_PATTERN = /^[a-z0-9]+$/i;
  const COMMENT_ID_PATTERN = /^[a-z0-9]+$/i;
  const LISTING_SORTS = new Set([
    "hot",
    "new",
    "rising",
    "controversial",
    "top",
    "gilded"
  ]);
  const COMMON_QUERY_PARAMS = [
    "after",
    "before",
    "count",
    "include_over_18",
    "t"
  ];
  const REDDIT_CHALLENGE_PARAMS = [
    "solution",
    "js_challenge",
    "jsc_token",
    "jsc_orig_r"
  ];

  function parseRedditRoute(input) {
    let url;

    try {
      url = input instanceof URL ? input : new URL(input, REDDIT_ORIGIN);
    } catch {
      return null;
    }

    if (url.protocol !== "https:" || url.hostname !== "www.reddit.com") {
      return null;
    }

    let parts;
    try {
      parts = url.pathname
        .split("/")
        .filter(Boolean)
        .map((part) => decodeURIComponent(part));
    } catch {
      return null;
    }

    if (
      parts[0] !== "r" ||
      !parts[1] ||
      !SUBREDDIT_PATTERN.test(parts[1])
    ) {
      return null;
    }

    const subreddit = parts[1];
    const section = (parts[2] || "").toLowerCase();

    if (section === "comments") {
      if (
        !parts[3] ||
        !POST_ID_PATTERN.test(parts[3]) ||
        parts.length > 7 ||
        (parts[5] && !COMMENT_ID_PATTERN.test(parts[5]))
      ) {
        return null;
      }

      return {
        kind: "comments",
        subreddit,
        postId: parts[3].toLowerCase(),
        commentId: parts[5] ? parts[5].toLowerCase() : null,
        sort: url.searchParams.get("sort") || "confidence",
        apiPath: `${trimTrailingSlash(url.pathname)}.json`
      };
    }

    if (section === "search") {
      if (parts.length !== 3) {
        return null;
      }

      return {
        kind: "search",
        subreddit,
        sort: url.searchParams.get("sort") || "relevance",
        query: url.searchParams.get("q") || "",
        apiPath: `/r/${encodeURIComponent(subreddit)}/search.json`
      };
    }

    if (parts.length > 3 || (section && !LISTING_SORTS.has(section))) {
      return null;
    }

    const sort = section || "hot";
    return {
      kind: "listing",
      subreddit,
      sort,
      apiPath:
        sort === "hot"
          ? `/r/${encodeURIComponent(subreddit)}/.json`
          : `/r/${encodeURIComponent(subreddit)}/${sort}.json`
    };
  }

  function buildApiUrl(route, search, overrides = {}) {
    const params =
      search instanceof URLSearchParams
        ? new URLSearchParams(search)
        : new URLSearchParams(search || "");
    const output = new URLSearchParams();
    const allowed = [...COMMON_QUERY_PARAMS];

    if (route.kind === "search") {
      allowed.push("q", "restrict_sr", "sort", "type");
    } else if (route.kind === "comments") {
      allowed.push("context", "depth", "sort");
    }

    for (const key of allowed) {
      const value = params.get(key);
      if (value !== null && value !== "") {
        output.set(key, value);
      }
    }

    for (const [key, value] of Object.entries(overrides)) {
      if (value === null || value === undefined || value === "") {
        output.delete(key);
      } else {
        output.set(key, String(value));
      }
    }

    output.set("raw_json", "1");
    if (route.kind === "comments") {
      output.set("limit", "500");
      output.set("depth", output.get("depth") || "10");
    } else {
      output.set("limit", "25");
      if (route.kind === "search") {
        output.set("restrict_sr", "on");
      }
    }

    return `${route.apiPath}?${output.toString()}`;
  }

  function buildPaginationUrls(currentUrl, listing) {
    const url =
      currentUrl instanceof URL
        ? new URL(currentUrl.href)
        : new URL(currentUrl, REDDIT_ORIGIN);
    removeRedditChallengeParams(url);
    const children = Array.isArray(listing.children) ? listing.children : [];
    const count = Math.max(0, parseInteger(url.searchParams.get("count")));
    const distance = Math.max(0, parseInteger(listing.dist) || children.length);
    const firstName = children[0]?.data?.name || null;
    const lastName = children.at(-1)?.data?.name || null;
    const movingForward = url.searchParams.has("after");
    const movingBackward = url.searchParams.has("before");
    const nextCursor =
      listing.after || (movingBackward && lastName ? lastName : null);
    const previousCursor =
      listing.before || (movingForward && firstName ? firstName : null);

    const next = nextCursor
      ? withCursor(url, "after", nextCursor, count + distance)
      : null;
    const previous = previousCursor
      ? withCursor(
          url,
          "before",
          previousCursor,
          Math.max(0, count - distance)
        )
      : null;

    return { next, previous };
  }

  function withCursor(source, direction, value, count) {
    const url = new URL(source.href);
    url.searchParams.delete("after");
    url.searchParams.delete("before");
    url.searchParams.set(direction, value);
    url.searchParams.set("count", String(count));
    return `${url.pathname}?${url.searchParams.toString()}${url.hash}`;
  }

  function trimTrailingSlash(value) {
    return value.length > 1 ? value.replace(/\/+$/, "") : value;
  }

  function parseInteger(value) {
    const parsed = Number.parseInt(value || "0", 10);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function formatNumber(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) {
      return "0";
    }

    return Math.round(number).toLocaleString("en-US");
  }

  function formatScore(value) {
    const number = Math.round(Number(value));
    if (!Number.isFinite(number)) {
      return "0";
    }

    const absolute = Math.abs(number);
    if (absolute < 1_000) {
      return String(number);
    }

    const scaled = number / 1_000;
    const precision = absolute < 10_000 ? 1 : 0;
    return `${scaled.toFixed(precision).replace(/\.0$/, "")}k`;
  }

  function formatRelativeTime(timestamp, now = Date.now() / 1000) {
    const seconds = Math.max(0, Math.floor(now - Number(timestamp || 0)));
    const units = [
      ["year", 31_536_000],
      ["month", 2_592_000],
      ["day", 86_400],
      ["hour", 3_600],
      ["minute", 60]
    ];

    for (const [name, size] of units) {
      if (seconds >= size) {
        const amount = Math.floor(seconds / size);
        return `${amount} ${name}${amount === 1 ? "" : "s"} ago`;
      }
    }

    return seconds < 10 ? "just now" : `${seconds} seconds ago`;
  }

  function formatCommunityAge(timestamp, now = Date.now() / 1000) {
    const created = Number(timestamp);
    const years = Math.max(
      0,
      (now - (Number.isFinite(created) ? created : now)) / 31_556_952
    );
    if (years >= 1) {
      const rounded = Math.floor(years);
      return `${rounded} year${rounded === 1 ? "" : "s"}`;
    }

    const months = Math.max(1, Math.floor(years * 12));
    return `${months} month${months === 1 ? "" : "s"}`;
  }

  function domainFromUrl(value) {
    try {
      const url = new URL(value);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        return "";
      }
      return url.hostname.replace(/^www\./, "");
    } catch {
      return "";
    }
  }

  function safeHttpUrl(value, base = REDDIT_ORIGIN) {
    if (typeof value !== "string" || value.trim() === "") {
      return null;
    }

    try {
      const url = new URL(value.trim(), base);
      return url.protocol === "http:" || url.protocol === "https:"
        ? url.href
        : null;
    } catch {
      return null;
    }
  }

  function cleanRedditUrl(value, base = REDDIT_ORIGIN) {
    const safe = safeHttpUrl(value, base);
    if (!safe) {
      return null;
    }

    const url = new URL(safe);
    if (url.hostname === "www.reddit.com") {
      removeRedditChallengeParams(url);
    }
    return url.href;
  }

  function removeRedditChallengeParams(url) {
    for (const name of REDDIT_CHALLENGE_PARAMS) {
      url.searchParams.delete(name);
    }
  }

  function stripFlairEmoji(value) {
    return String(value || "")
      .replace(/^(?::[^:\s]+:\s*)+/, "")
      .trim();
  }

  function pluralize(value, singular, plural = `${singular}s`) {
    return `${formatNumber(value)} ${Number(value) === 1 ? singular : plural}`;
  }

  function nestCommentThings(things) {
    const nodes = [];
    const seen = new Set();

    for (const thing of Array.isArray(things) ? things : []) {
      if (!thing?.data || (thing.kind !== "t1" && thing.kind !== "more")) {
        continue;
      }

      const identity =
        thing.data.name ||
        `${thing.kind}_${thing.data.id || thing.data.children?.join(",") || nodes.length}`;
      if (seen.has(identity)) {
        continue;
      }
      seen.add(identity);

      const data = { ...thing.data };
      if (thing.kind === "t1") {
        const existingReplies = Array.isArray(data.replies?.data?.children)
          ? data.replies.data.children
          : [];
        data.replies = {
          kind: "Listing",
          data: { children: [...existingReplies] }
        };
      }

      nodes.push({ kind: thing.kind, data });
    }

    const commentsByName = new Map(
      nodes
        .filter((node) => node.kind === "t1")
        .map((node) => [node.data.name || `t1_${node.data.id}`, node])
    );
    const roots = [];

    for (const node of nodes) {
      const parent = commentsByName.get(node.data.parent_id);
      if (parent && parent !== node) {
        parent.data.replies.data.children.push(node);
      } else {
        roots.push(node);
      }
    }

    return roots;
  }

  return {
    REDDIT_ORIGIN,
    buildApiUrl,
    buildPaginationUrls,
    cleanRedditUrl,
    domainFromUrl,
    formatCommunityAge,
    formatNumber,
    formatRelativeTime,
    formatScore,
    nestCommentThings,
    parseRedditRoute,
    pluralize,
    safeHttpUrl,
    stripFlairEmoji
  };
});
