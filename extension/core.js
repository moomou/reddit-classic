"use strict";

(function initCore(root, factory) {
  const api = factory();

  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.RedditClassicCore = api;
    // Older content scripts still use this reader name during updates.
    root.RedditClassicPageData = { readPageData: api.readPageData };
  }
})(typeof globalThis === "object" ? globalThis : this, function createCore() {
  const REDDIT_ORIGIN = "https://www.reddit.com";
  const LISTING_PAGE_SIZE = 25;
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

    const querySort = (url.searchParams.get("sort") || "").toLowerCase();
    const sort = section || (LISTING_SORTS.has(querySort) ? querySort : "hot");
    return {
      kind: "listing",
      subreddit,
      sort,
      apiPath: `/r/${encodeURIComponent(subreddit)}/${sort}.json`
    };
  }

  function buildPageUrl(input, base = REDDIT_ORIGIN) {
    const cleaned = cleanRedditUrl(input, base);
    const route = cleaned && parseRedditRoute(cleaned);
    if (!route) {
      return null;
    }
    const url = new URL(cleaned);
    if (route.kind === "listing") {
      // A bare community URL can use a remembered default instead of Hot.
      url.pathname = `/r/${encodeURIComponent(route.subreddit)}/${route.sort}/`;
      url.searchParams.delete("sort");
    }
    return url.href;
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
      output.set("limit", String(LISTING_PAGE_SIZE));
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

  function preparePageDocument(document) {
    const snapshot = document.cloneNode(true);
    snapshot.querySelector("#reddit-classic-root")?.remove();
    let templates = snapshot.querySelectorAll("template");
    while (templates.length) {
      for (const template of templates) {
        template.replaceWith(template.content);
      }
      templates = snapshot.querySelectorAll("template");
    }
    return snapshot;
  }

  function readCommunityData(document, route) {
    const header = [...document.querySelectorAll("shreddit-subreddit-header")].find((node) =>
      (node.getAttribute("name") || node.getAttribute("prefixed-name")?.replace(/^r\//, ""))
        ?.toLowerCase() === route.subreddit.toLowerCase()
    );
    const description = header?.getAttribute("description") ||
      (route.kind === "listing"
        ? document.querySelector('meta[property="og:description"]')?.getAttribute("content")
        : null);
    if (!header && !description) {
      return null;
    }
    return {
      title: header?.getAttribute("display-name") || route.subreddit,
      public_description: description || "",
      subscribers: nonnegativeInteger(header?.getAttribute("subscribers")),
      accounts_active: nonnegativeInteger(header?.getAttribute("accounts-active")),
      created_utc: timestamp(header?.getAttribute("created-utc")),
      weekly_active_users: nonnegativeInteger(header?.getAttribute("weekly-active-users")),
      weekly_contributions: nonnegativeInteger(header?.getAttribute("weekly-contributions"))
    };
  }

  function readPageLoaders(document, route, pageUrl = REDDIT_ORIGIN) {
    const loaders = [];
    const seen = new Set();
    const postName = route.kind === "comments" ? `t3_${route.postId}` : null;
    for (const node of document.querySelectorAll("faceplate-partial[src]")) {
      if ((node.getAttribute("method") || "GET").toUpperCase() !== "GET" ||
          node.querySelector("shreddit-post[permalink], shreddit-comment[thingid], shreddit-subreddit-header")) {
        continue;
      }
      let url;
      try {
        url = new URL(node.getAttribute("src"), pageUrl);
        url.hash = "";
      } catch {
        continue;
      }
      if (url.origin !== REDDIT_ORIGIN || url.username || url.password ||
          !url.pathname.startsWith("/svc/shreddit/")) {
        continue;
      }
      const owner = node.closest("shreddit-comment-tree");
      const ownerPost = owner?.getAttribute("post-id");
      if (ownerPost && ownerPost !== postName) {
        continue;
      }
      const communityName = url.searchParams.get("name");
      let kind;
      if (/\/subreddit-right-rail(?:\/|$)/.test(url.pathname)) {
        kind = "community";
      } else if (route.kind !== "comments" && isFeedUrl(url, route, pageUrl) &&
                 !node.closest('shreddit-post, aside, [role="complementary"], [data-reddit-classic-partial="community"]')) {
        kind = "feed";
      } else if (route.kind === "comments" && !node.closest('shreddit-post, [slot="comment"]') &&
                 (owner || /(?:comment-tree|more-comments)(?:\/|$)/.test(url.pathname))) {
        const contextMatches = ownerPost === postName ||
          node.closest("shreddit-comment")?.getAttribute("postid") === postName ||
          url.pathname.split("/").some((part) => part === postName || part === route.postId) ||
          [...url.searchParams.values()].some((value) => value === postName || value === route.postId);
        if (!contextMatches) {
          continue;
        }
        kind = "comments";
      } else {
        continue;
      }
      if ((kind === "community" || (kind === "feed" && route.kind === "listing")) && communityName &&
          communityName.toLowerCase().replace(/^r\//, "") !== route.subreddit.toLowerCase()) {
        continue;
      }
      const searchQuery = url.searchParams.get("q") ?? url.searchParams.get("query");
      if (kind === "feed" && route.kind === "search" && searchQuery !== null &&
          searchQuery !== route.query) {
        continue;
      }
      const explicitParent = node.getAttribute("parentid") || node.getAttribute("parent-id") ||
        url.searchParams.get("parentId") || url.searchParams.get("parent_id");
      const parentId = /^t[13]_[a-z0-9]+$/i.test(explicitParent || "")
        ? explicitParent
        : node.closest("shreddit-comment")?.getAttribute("thingid") || postName;
      if (kind === "comments" && parentId?.startsWith("t3_") && parentId !== postName) {
        continue;
      }
      const key = `${kind}:${parentId || ""}:${url.href}`;
      if (!seen.has(key)) {
        seen.add(key);
        loaders.push({
          key, kind, url: url.href, parentId, element: node,
          count: nonnegativeInteger(node.getAttribute("count"))
        });
      }
    }
    return loaders;
  }

  function sameTimeWindow(url, route, pageUrl) {
    if (route.kind !== "search" && !["top", "controversial"].includes(route.sort)) {
      return true;
    }
    return (url.searchParams.get("t") || "all").toLowerCase() ===
      (new URL(pageUrl, REDDIT_ORIGIN).searchParams.get("t") || "all").toLowerCase();
  }

  function isFeedUrl(url, route, pageUrl) {
    const querySort = url.searchParams.get("sort");
    if ((querySort && querySort.toLowerCase() !== route.sort.toLowerCase()) ||
        !sameTimeWindow(url, route, pageUrl)) {
      return false;
    }
    if (route.kind === "search") {
      return /\/search(?:[-/]|$)/.test(url.pathname);
    }
    if (["all", "popular"].includes(route.subreddit.toLowerCase())) {
      return /^\/svc\/shreddit\/feeds\/popular-feed\/?$/.test(url.pathname) &&
        querySort?.toLowerCase() === route.sort;
    }
    const match = url.pathname.match(/^\/svc\/shreddit\/community-more-posts\/([a-z]+)\/?$/i);
    return match?.[1].toLowerCase() === route.sort &&
      url.searchParams.get("name")?.toLowerCase().replace(/^r\//, "") === route.subreddit.toLowerCase();
  }

  function readPageData(document, route, pageUrl) {
    if (document.querySelector("shreddit-interstitial")) {
      return null;
    }

    const posts = [];
    const seen = new Set();
    const postNodes = route.kind === "search" ? [] : document.querySelectorAll(
      route.kind === "listing"
        ? 'shreddit-feed shreddit-post, [data-reddit-classic-partial="feed"] shreddit-post'
        : "shreddit-post"
    );
    for (const node of postNodes) {
      if (node.parentElement?.closest("shreddit-post") ||
          node.closest('aside, [role="complementary"], [data-reddit-classic-partial="community"]') || isPromoted(node)) {
        continue;
      }

      const post = readPost(node);
      if (!post || seen.has(post.name) || !belongsToRoute(post, route)) {
        continue;
      }
      seen.add(post.name);
      posts.push({ kind: "t3", data: post });
    }

    if (route.kind === "comments") {
      const post = posts.find((thing) => thing.data.id === route.postId);
      return post
        ? [listing([post]), listing(readComments(document, post.data, route, pageUrl))]
        : null;
    }

    if (route.kind === "search") {
      readSearchPosts(document, route, posts, seen);
    }

    const emptySearch = route.kind === "search" && document.querySelector(
      'search-telemetry-tracker[view-events="search/view/no_results"]'
    );
    if (posts.length === 0 && !emptySearch) {
      return null;
    }

    const result = listing(
      posts,
      readCursor(document, "next", route, pageUrl),
      readCursor(document, "prev", route, pageUrl)
    );
    result.data.native_next = readPageLink(document, "next", route, pageUrl);
    result.data.native_previous = readPageLink(document, "prev", route, pageUrl);
    result.data.native_more = readPageLoaders(document, route, pageUrl)
      .filter((loader) => loader.kind === "feed")
      .map(({ key, url }) => ({ key, url }));
    return result;
  }

  function listing(children, after = null, before = null) {
    return {
      kind: "Listing",
      data: { children, dist: children.length, after, before }
    };
  }

  function belongsToRoute(post, route) {
    const postRoute = parseRedditRoute(post.permalink);
    return postRoute?.kind === "comments" &&
      (["all", "popular"].includes(route.subreddit.toLowerCase()) ||
        postRoute.subreddit.toLowerCase() === route.subreddit.toLowerCase());
  }

  function isPromoted(node) {
    return ["promoted", "is-promoted"].some((name) =>
      node.hasAttribute(name) && node.getAttribute(name) !== "false"
    ) || node.getAttribute("post-type") === "promoted";
  }

  function owned(node, selector, ownerTag) {
    return [...node.querySelectorAll(selector)].find(
      (child) => child.closest(ownerTag) === node
    ) || null;
  }

  function integer(value) {
    if (typeof value !== "string" || !/^-?\d+$/.test(value)) {
      return null;
    }
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : null;
  }

  function nonnegativeInteger(value) {
    const number = integer(value);
    return number !== null && number >= 0 ? number : null;
  }

  function timestamp(value) {
    if (!value) {
      return null;
    }
    const numeric = Number(value);
    const seconds = Number.isFinite(numeric)
      ? numeric / (numeric > 1e12 ? 1000 : 1)
      : Date.parse(value) / 1000;
    return Number.isFinite(seconds) &&
      Number.isFinite(new Date(seconds * 1000).getTime())
      ? seconds
      : null;
  }

  function readPost(node) {
    const permalink = node.getAttribute("permalink");
    const route = parseRedditRoute(permalink);
    const title = node.getAttribute("post-title") ||
      owned(node, 'h1, [slot="title"]', "shreddit-post")?.textContent.trim();
    if (route?.kind !== "comments" || !title) {
      return null;
    }

    const body = owned(node, '[slot="text-body"]', "shreddit-post");
    const mediaImages = [...node.querySelectorAll(
      'img[id^="post-image"], [slot="post-media-container"] img'
    )].filter((image) => image.closest("shreddit-post") === node);
    const thumbnail = owned(node, '[slot="thumbnail"] img', "shreddit-post");
    const images = [...new Set((mediaImages.length ? mediaImages : [thumbnail])
      .map((image) => safeHttpUrl(image?.getAttribute("src"))).filter(Boolean))];
    const video = owned(node, "video[src], video source[src]", "shreddit-post");
    let videoUrl = safeHttpUrl(video?.getAttribute("src"));
    const player = owned(
      node,
      "shreddit-player[packaged-media-json], shreddit-player-2[packaged-media-json]",
      "shreddit-post"
    );
    if (!videoUrl && player) {
      let media;
      try {
        media = JSON.parse(player.getAttribute("packaged-media-json"));
      } catch {
        console.warn("Reddit Classic ignored invalid packaged media metadata.");
      }
      if (Array.isArray(media?.playbackMp4s?.permutations)) {
        videoUrl = media.playbackMp4s.permutations
          .map((item) => safeHttpUrl(item?.source?.url)).find(Boolean) || null;
      }
    }
    const domain = node.getAttribute("domain") || "";

    return {
      id: route.postId,
      name: `t3_${route.postId}`,
      permalink,
      title,
      author: node.getAttribute("author"),
      score: integer(node.getAttribute("score")),
      num_comments: nonnegativeInteger(node.getAttribute("comment-count")),
      created_utc: timestamp(node.getAttribute("created-timestamp")),
      url: safeHttpUrl(node.getAttribute("content-href")) || permalink,
      domain,
      is_self: node.getAttribute("post-type") === "text" || domain.startsWith("self."),
      selftext_html: body?.innerHTML || "",
      thumbnail: images[0] || null,
      preview: images.length ? { images: images.map((url) => ({ source: { url } })) } : null,
      is_gallery: node.getAttribute("post-type") === "gallery",
      secure_media: videoUrl ? { reddit_video: { fallback_url: videoUrl } } : null,
      stickied: node.hasAttribute("is-stickied") && node.getAttribute("is-stickied") !== "false",
      over_18: node.hasAttribute("is-nsfw") && node.getAttribute("is-nsfw") !== "false",
      link_flair_text: node.getAttribute("post-flair-text") ||
        owned(node, 'shreddit-post-flair, [slot="post-flair"], [slot="link-flair"]', "shreddit-post")
          ?.textContent.trim() || ""
    };
  }

  function readComments(document, post, route, pageUrl) {
    const things = [];
    const seen = new Set();
    const ancestors = new Map();
    const tree = [...document.querySelectorAll("shreddit-comment-tree")].find(
      (node) => node.getAttribute("post-id") === post.name
    ) || document;
    for (const node of tree.querySelectorAll("shreddit-comment")) {
      const name = node.getAttribute("thingid");
      const postId = node.getAttribute("postid") ||
        node.closest("shreddit-comment-tree")?.getAttribute("post-id");
      if (!/^t1_[a-z0-9]+$/i.test(name || "") || seen.has(name) ||
          (postId && postId !== post.name)) {
        continue;
      }
      seen.add(name);

      const depth = integer(node.getAttribute("depth")) ?? 0;
      const parent = node.getAttribute("parentid") ||
        node.parentElement?.closest("shreddit-comment")?.getAttribute("thingid") ||
        ancestors.get(depth - 1) || post.name;
      for (const knownDepth of ancestors.keys()) {
        if (knownDepth >= depth) {
          ancestors.delete(knownDepth);
        }
      }
      ancestors.set(depth, name);
      const body = owned(node, '[slot="comment"]', "shreddit-comment");
      things.push({
        kind: "t1",
        data: {
          id: name.slice(3),
          name,
          parent_id: parent,
          author: node.getAttribute("author"),
          score: integer(node.getAttribute("score")),
          created_utc: timestamp(
            node.getAttribute("created") || node.getAttribute("created-timestamp")
          ),
          permalink: node.getAttribute("permalink") || `${post.permalink}${name.slice(3)}/`,
          body_html: body?.innerHTML || "",
          replies: ""
        }
      });
    }
    for (const loader of readPageLoaders(document, route, pageUrl)) {
      if (loader.kind === "comments") {
        things.push({
          kind: "more",
          data: {
            id: loader.key,
            name: loader.key,
            parent_id: loader.parentId,
            count: loader.count,
            native_key: loader.key,
            native_url: loader.url
          }
        });
      }
    }
    return nestCommentThings(things);
  }

  function readSearchPosts(document, route, posts, seen) {
    for (const link of document.querySelectorAll(
      'a[data-testid="post-title"], a[data-testid="post-title-text"]'
    )) {
      const permalink = link.getAttribute("href");
      const postRoute = parseRedditRoute(permalink);
      if (postRoute?.kind !== "comments" || seen.has(`t3_${postRoute.postId}`)) {
        continue;
      }
      const card = link.closest('search-telemetry-tracker[view-events*="/post"]');
      if (!card) {
        continue;
      }
      const counters = card.querySelectorAll(
        '[data-testid="search-counter-row"] faceplate-number[number]'
      );
      const authorLink = card.querySelector('a[href^="/user/"]');
      const post = {
        id: postRoute.postId,
        name: `t3_${postRoute.postId}`,
        permalink,
        title: link.textContent.trim().replace(/\s+/g, " "),
        author: authorLink?.textContent.trim().replace(/^u\//, "") || null,
        score: integer(counters[0]?.getAttribute("number")),
        num_comments: nonnegativeInteger(counters[1]?.getAttribute("number")),
        created_utc: timestamp(card.querySelector("faceplate-timeago[ts]")?.getAttribute("ts")),
        url: permalink
      };
      if (post.title && belongsToRoute(post, route)) {
        seen.add(post.name);
        posts.push({ kind: "t3", data: post });
      }
    }
  }

  function readPageLink(document, rel, route, pageUrl = `${REDDIT_ORIGIN}/r/${route.subreddit}/`) {
    for (const link of document.querySelectorAll(`a[rel~="${rel}"][href]`)) {
      let url;
      try {
        url = new URL(link.getAttribute("href"), pageUrl);
      } catch {
        continue;
      }
      url.hash = "";
      const current = new URL(pageUrl);
      current.hash = "";
      const nextRoute = parseRedditRoute(url);
      if (url.origin === REDDIT_ORIGIN && url.href !== current.href &&
          nextRoute?.kind === route.kind &&
          nextRoute.subreddit.toLowerCase() === route.subreddit.toLowerCase() &&
          nextRoute.sort === route.sort && nextRoute.query === route.query &&
          sameTimeWindow(url, route, pageUrl) &&
          !url.username && !url.password && !/\.json\/?$/.test(url.pathname)) {
        return url.href;
      }
    }
    return null;
  }

  function readCursor(document, rel, route, pageUrl) {
    const href = readPageLink(document, rel, route, pageUrl);
    const cursor = href ? new URL(href).searchParams.get(rel === "next" ? "after" : "before") : null;
    return /^t3_[a-z0-9]+$/i.test(cursor || "") ? cursor : null;
  }

  return {
    LISTING_PAGE_SIZE,
    REDDIT_ORIGIN,
    buildApiUrl,
    buildPageUrl,
    buildPaginationUrls,
    cleanRedditUrl,
    domainFromUrl,
    formatCommunityAge,
    formatNumber,
    formatRelativeTime,
    formatScore,
    nestCommentThings,
    parseRedditRoute,
    preparePageDocument,
    pluralize,
    readCommunityData,
    readPageData,
    readPageLoaders,
    safeHttpUrl,
    stripFlairEmoji
  };
});
