"use strict";

document.documentElement.classList.add("reddit-classic-loading");
const BYPASS_STORAGE_KEY = "reddit-classic-bypass-once";
const PAGE_CACHE_LIMIT = 8;
const pageCache = new Map();
const communityCache = new Map();
let classicNavigationInterceptorInstalled = false;
let classicRoot = null;
let activeNavigation = null;
let navigationSequence = 0;

installClassicNavigationInterceptor();
installHistoryNavigation();

(async function startRedditClassic() {
  const core = globalThis.RedditClassicCore;
  const route = core?.parseRedditRoute(globalThis.location.href);

  if (!core || !route || shouldBypassClassic()) {
    revealCurrentReddit();
    return;
  }

  await waitForBody();
  classicRoot = element("div", {
    id: "reddit-classic-root",
    "aria-busy": "true"
  });
  document.body.append(classicRoot);
  installInteractions(classicRoot);
  activateClassicView();
  renderLoading(classicRoot, route);
  history.scrollRestoration = "manual";

  await navigateClassic(globalThis.location.href, {
    historyMode: "replace",
    initial: true,
    scrollY: 0
  });
})();

function waitForBody() {
  if (document.body) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    document.addEventListener("DOMContentLoaded", resolve, { once: true });
  });
}

async function fetchPageData(apiUrl, signal) {
  const response = await fetch(apiUrl, {
    credentials: "include",
    headers: {
      Accept: "application/json"
    },
    signal
  });

  if (!response.ok) {
    throw new Error(`Reddit returned HTTP ${response.status} for the page data.`);
  }

  return response.json();
}

async function fetchCommunity(subreddit, signal) {
  const url = `/r/${encodeURIComponent(subreddit)}/about.json?raw_json=1`;

  try {
    const response = await fetch(url, {
      credentials: "include",
      headers: {
        Accept: "application/json"
      },
      signal
    });

    if (!response.ok) {
      return {
        data: null,
        error: `Community details returned HTTP ${response.status}.`
      };
    }

    const payload = await response.json();
    return { data: payload?.data || null, error: null };
  } catch (error) {
    if (error.name === "AbortError") {
      throw error;
    }

    return {
      data: null,
      error: `Community details failed to load: ${error.message}`
    };
  }
}

async function navigateClassic(
  destination,
  { historyMode = "push", initial = false, scrollY = 0 } = {}
) {
  const core = globalThis.RedditClassicCore;
  const cleanedUrl = core.cleanRedditUrl(destination, globalThis.location.origin);
  const route = cleanedUrl ? core.parseRedditRoute(cleanedUrl) : null;

  if (!route || !classicRoot) {
    leaveClassic(destination);
    return false;
  }

  activeNavigation?.controller.abort();
  const navigation = {
    id: ++navigationSequence,
    controller: new AbortController()
  };
  activeNavigation = navigation;
  setNavigationPending(true);
  clearNavigationError();

  const targetUrl = new URL(cleanedUrl);
  const apiUrl = core.buildApiUrl(route, targetUrl.search);

  try {
    const [pageData, communityResult] = await Promise.all([
      getPageData(apiUrl, navigation.controller.signal),
      getCommunityData(route.subreddit, navigation.controller.signal)
    ]);

    if (activeNavigation?.id !== navigation.id) {
      return false;
    }

    updateHistory(targetUrl, historyMode, scrollY);
    renderApplication(
      classicRoot,
      route,
      pageData,
      communityResult,
      targetUrl.href
    );
    document.title = buildDocumentTitle(route, pageData, communityResult.data);
    globalThis.scrollTo(0, scrollY);
    return true;
  } catch (error) {
    if (error.name === "AbortError" || activeNavigation?.id !== navigation.id) {
      return false;
    }

    console.error("Reddit Classic could not render this page.", error);
    if (initial) {
      renderFatalError(classicRoot, route, error);
    } else {
      showNavigationError(error);
    }
    return false;
  } finally {
    if (activeNavigation?.id === navigation.id) {
      activeNavigation = null;
      setNavigationPending(false);
    }
  }
}

async function getPageData(apiUrl, signal) {
  if (pageCache.has(apiUrl)) {
    return pageCache.get(apiUrl);
  }

  const data = await fetchPageData(apiUrl, signal);
  setBoundedCache(pageCache, apiUrl, data);
  return data;
}

async function getCommunityData(subreddit, signal) {
  const cacheKey = subreddit.toLowerCase();
  if (communityCache.has(cacheKey)) {
    return communityCache.get(cacheKey);
  }

  const result = await fetchCommunity(subreddit, signal);
  setBoundedCache(communityCache, cacheKey, result);
  return result;
}

function setBoundedCache(cache, key, value) {
  cache.delete(key);
  cache.set(key, value);

  while (cache.size > PAGE_CACHE_LIMIT) {
    cache.delete(cache.keys().next().value);
  }
}

function updateHistory(targetUrl, mode, scrollY) {
  const relativeUrl = `${targetUrl.pathname}${targetUrl.search}${targetUrl.hash}`;
  const state = {
    redditClassic: true,
    scrollY: Math.max(0, Number(scrollY) || 0)
  };

  if (mode === "push") {
    history.replaceState(
      {
        ...history.state,
        redditClassic: true,
        scrollY: globalThis.scrollY
      },
      "",
      globalThis.location.href
    );
    history.pushState(state, "", relativeUrl);
  } else if (mode === "replace") {
    history.replaceState(state, "", relativeUrl);
  }
}

function setNavigationPending(pending) {
  if (!classicRoot) {
    return;
  }

  classicRoot.classList.toggle("orc-navigating", pending);
  classicRoot.setAttribute("aria-busy", String(pending));
}

function showNavigationError(error) {
  if (!classicRoot) {
    return;
  }

  const notice = element(
    "div",
    {
      class: "orc-navigation-error",
      role: "alert"
    },
    `Couldn't load that page: ${error.message}`
  );
  classicRoot.prepend(notice);
}

function clearNavigationError() {
  classicRoot?.querySelector(".orc-navigation-error")?.remove();
}

function renderLoading(root, route) {
  root.replaceChildren(
    buildHeader(route),
    element(
      "main",
      { class: "orc-loading-panel" },
      element("span", { class: "orc-throbber", "aria-hidden": "true" }),
      `loading r/${route.subreddit}...`
    )
  );
}

function renderApplication(root, route, pageData, communityResult, pageUrl) {
  const community = communityResult.data;
  const content =
    route.kind === "comments"
      ? buildCommentsPage(route, pageData)
      : buildListingPage(route, pageData, pageUrl);

  root.replaceChildren(
    buildHeader(route),
    buildSidebar(route, community, communityResult.error),
    content,
    buildFooter()
  );
}

function buildHeader(route) {
  const subredditPath = `/r/${encodeURIComponent(route.subreddit)}`;
  const tabs = [
    ["hot", "hot", `${subredditPath}/`],
    ["new", "new", `${subredditPath}/new/`],
    ["rising", "rising", `${subredditPath}/rising/`],
    ["controversial", "controversial", `${subredditPath}/controversial/`],
    ["top", "top", `${subredditPath}/top/`],
    ["gilded", "gilded", `${subredditPath}/gilded/`],
    ["wiki", "wiki", `${subredditPath}/wiki/`]
  ];
  const selectedTab =
    route.kind === "listing"
      ? route.sort
      : route.kind === "search"
        ? null
        : "comments";

  return element(
    "header",
    { class: "orc-header" },
    element(
      "nav",
      { class: "orc-sr-bar", "aria-label": "Subreddit shortcuts" },
      element(
        "a",
        { class: "orc-sr-dropdown", href: "/subreddits/" },
        "MY SUBREDDITS",
        element("span", { "aria-hidden": "true" }, "▼")
      ),
      shortcutLink("HOME", "/"),
      separator("-"),
      shortcutLink("POPULAR", "/r/popular/"),
      separator("-"),
      shortcutLink("ALL", "/r/all/"),
      separator("-"),
      shortcutLink("RANDOM", "/r/random/"),
      separator("|"),
      shortcutLink("ASKREDDIT", "/r/AskReddit/"),
      separator("-"),
      shortcutLink("WORLDNEWS", "/r/worldnews/"),
      separator("-"),
      shortcutLink("VIDEOS", "/r/videos/"),
      separator("-"),
      shortcutLink("FUNNY", "/r/funny/"),
      separator("-"),
      shortcutLink("TODAYILEARNED", "/r/todayilearned/"),
      separator("-"),
      shortcutLink("PICS", "/r/pics/"),
      separator("-"),
      shortcutLink("GAMING", "/r/gaming/"),
      separator("-"),
      shortcutLink(route.subreddit.toUpperCase(), `${subredditPath}/`)
    ),
    element(
      "div",
      { class: "orc-header-main" },
      element("a", {
        class: "orc-logo",
        href: "/",
        "aria-label": "reddit home"
      }),
      element(
        "span",
        { class: "orc-pagename" },
        element(
          "a",
          { href: `${subredditPath}/` },
          route.subreddit.toUpperCase()
        )
      ),
      element(
        "nav",
        { class: "orc-tabmenu", "aria-label": "Subreddit views" },
        ...tabs.map(([id, label, href]) =>
          element(
            "span",
            { class: selectedTab === id ? "orc-selected" : "" },
            element("a", { href }, label)
          )
        )
      ),
      element(
        "div",
        { class: "orc-userbar" },
        "Want to join? ",
        element("a", { href: loginUrl() }, "Log in or sign up"),
        " in seconds.",
        separator("|"),
        element(
          "button",
          {
            class: "orc-link-button",
            type: "button",
            "data-show-current": "true"
          },
          "new reddit"
        )
      )
    )
  );
}

function shortcutLink(label, href) {
  return element("a", { href }, label);
}

function separator(value = "|") {
  return element("span", { class: "orc-separator", "aria-hidden": "true" }, value);
}

function buildSidebar(route, community, communityError) {
  const subredditPath = `/r/${encodeURIComponent(route.subreddit)}`;
  const search = element(
    "form",
    {
      class: "orc-search",
      action: `${subredditPath}/search`,
      method: "get"
    },
    element("input", {
      type: "search",
      name: "q",
      value: route.kind === "search" ? route.query : "",
      placeholder: "search",
      "aria-label": `Search r/${route.subreddit}`
    }),
    element("input", { type: "hidden", name: "restrict_sr", value: "on" }),
    element("button", { type: "submit", "aria-label": "Search" }, "⌕")
  );

  const sidebar = element(
    "aside",
    { class: "orc-side", "aria-label": "Subreddit sidebar" },
    search,
    moreLink("Submit a new link", `${subredditPath}/submit`),
    moreLink("Submit a new text post", `${subredditPath}/submit?selftext=true`),
    element(
      "section",
      { class: "orc-titlebox" },
      element(
        "h1",
        null,
        element("a", { href: `${subredditPath}/` }, `r/${route.subreddit}`)
      ),
      element(
        "div",
        { class: "orc-subscribe-row" },
        element("a", { class: "orc-join", href: loginUrl() }, "join"),
        community
          ? element(
              "span",
              { class: "orc-subscribers" },
              element(
                "strong",
                null,
                globalThis.RedditClassicCore.formatNumber(community.subscribers)
              ),
              " readers"
            )
          : null
      ),
      community?.accounts_active
        ? element(
            "div",
            { class: "orc-active-count" },
            element(
              "strong",
              null,
              globalThis.RedditClassicCore.formatNumber(community.accounts_active)
            ),
            " users here now"
          )
        : null,
      community?.public_description
        ? element("p", { class: "orc-public-description" }, community.public_description)
        : null,
      community?.description_html
        ? buildMarkdown(community.description_html, "orc-sidebar-description")
        : null,
      community
        ? element(
            "p",
            { class: "orc-community-age" },
            `a community for ${globalThis.RedditClassicCore.formatCommunityAge(
              community.created_utc
            )}`
          )
        : null,
      communityError
        ? element("p", { class: "orc-sidebar-error" }, communityError)
        : null
    ),
    element(
      "section",
      { class: "orc-side-section" },
      element("h2", null, "MODERATORS"),
      element(
        "ul",
        null,
        element(
          "li",
          null,
          element("a", { href: `${subredditPath}/about/moderators/` }, "message the mods")
        )
      )
    )
  );

  return sidebar;
}

function moreLink(label, href) {
  return element(
    "div",
    { class: "orc-morelink" },
    element("a", { href }, label),
    element("span", { class: "orc-morelink-nub", "aria-hidden": "true" })
  );
}

function buildListingPage(route, payload, pageUrl) {
  const listing = payload?.data;
  if (!listing || !Array.isArray(listing.children)) {
    throw new Error("Reddit returned an invalid listing response.");
  }

  const count = Math.max(
    0,
    Number.parseInt(new URL(pageUrl).searchParams.get("count") || "0", 10)
  );
  const main = element("main", { class: "orc-content", id: "siteTable" });

  if (route.kind === "search") {
    main.append(buildSearchSummary(route, listing));
  }

  if (listing.children.length === 0) {
    main.append(
      element(
        "div",
        { class: "orc-infobar" },
        route.kind === "search"
          ? "there doesn't seem to be anything here"
          : "there are no posts in this listing"
      )
    );
  } else {
    listing.children.forEach((child, index) => {
      if (child?.kind === "t3" && child.data) {
        main.append(buildPost(child.data, count + index + 1, false));
      }
    });
  }

  main.append(buildNextPrevious(listing, pageUrl));
  return main;
}

function buildSearchSummary(route, listing) {
  return element(
    "section",
    { class: "orc-search-summary" },
    element("h1", null, `search results for: ${route.query || "(empty query)"}`),
    element(
      "p",
      null,
      `${globalThis.RedditClassicCore.formatNumber(listing.dist)} results shown from r/${route.subreddit}`
    )
  );
}

function buildNextPrevious(listing, pageUrl) {
  const urls = globalThis.RedditClassicCore.buildPaginationUrls(
    pageUrl,
    listing
  );

  if (!urls.previous && !urls.next) {
    return element("div", { class: "orc-nav-buttons orc-nav-buttons-empty" });
  }

  return element(
    "nav",
    { class: "orc-nav-buttons", "aria-label": "Listing pages" },
    "view more: ",
    urls.previous
      ? element("a", { href: urls.previous, rel: "prev" }, "‹ prev")
      : null,
    urls.previous && urls.next ? separator(" ") : null,
    urls.next ? element("a", { href: urls.next, rel: "next" }, "next ›") : null
  );
}

function buildCommentsPage(route, payload) {
  if (
    !Array.isArray(payload) ||
    !payload[0]?.data?.children?.[0]?.data ||
    !payload[1]?.data
  ) {
    throw new Error("Reddit returned an invalid comments response.");
  }

  const post = payload[0].data.children[0].data;
  const comments = payload[1].data.children || [];
  const main = element(
    "main",
    { class: "orc-content orc-comments-page" },
    buildPost(post, null, true),
    element(
      "section",
      { class: "orc-commentarea" },
      element(
        "div",
        { class: "orc-panestack-title" },
        element(
          "span",
          null,
          `all ${globalThis.RedditClassicCore.pluralize(
            post.num_comments,
            "comment"
          )}`
        )
      ),
      buildCommentSort(route),
      element(
        "div",
        { class: "orc-login-required" },
        element("a", { href: loginUrl() }, "Log in or sign up"),
        " to leave a comment"
      ),
      element(
        "div",
        { class: "orc-sitetable orc-comment-list" },
        ...comments.map((comment) => buildCommentNode(comment, route)).filter(Boolean)
      )
    )
  );

  return main;
}

function buildCommentSort(route) {
  const options = [
    ["confidence", "best"],
    ["top", "top"],
    ["new", "new"],
    ["controversial", "controversial"],
    ["old", "old"],
    ["qa", "q&a"]
  ];

  return element(
    "form",
    { class: "orc-comment-sort", "data-comment-sort": "true" },
    "sorted by: ",
    element(
      "select",
      { name: "sort", "aria-label": "Comment sort" },
      ...options.map(([value, label]) =>
        element(
          "option",
          { value, selected: route.sort === value ? "" : null },
          label
        )
      )
    )
  );
}

function buildCommentNode(node, route) {
  if (!node?.data) {
    return null;
  }

  if (node.kind === "more") {
    const count = node.data.count || node.data.children?.length || 0;
    return element(
      "div",
      {
        class: "orc-more-comments",
        "data-more-container": "true"
      },
      element(
        "a",
        {
          href: `/r/${encodeURIComponent(route.subreddit)}/comments/${encodeURIComponent(
            route.postId
          )}/`,
          "data-load-more": "true",
          "data-children": (node.data.children || []).join(","),
          "data-post-id": route.postId,
          "data-subreddit": route.subreddit,
          "data-sort": route.sort
        },
        `load more comments (${globalThis.RedditClassicCore.formatNumber(count)} replies)`
      )
    );
  }

  if (node.kind !== "t1") {
    return null;
  }

  const comment = node.data;
  const replies = Array.isArray(comment.replies?.data?.children)
    ? comment.replies.data.children
    : [];
  const commentElement = element(
    "article",
    {
      class: `orc-comment${comment.stickied ? " orc-comment-stickied" : ""}`,
      id: `thing_t1_${comment.id}`
    },
    element(
      "div",
      { class: "orc-comment-midcol", "aria-label": "Vote controls" },
      voteButton("up", comment.permalink),
      voteButton("down", comment.permalink)
    ),
    element(
      "div",
      { class: "orc-comment-entry" },
      element(
        "p",
        { class: "orc-tagline" },
        element(
          "button",
          {
            class: "orc-collapse",
            type: "button",
            "data-collapse-comment": "true",
            "aria-expanded": "true"
          },
          "[–]"
        ),
        " ",
        authorLink(comment.author),
        comment.author_flair_text
          ? element(
              "span",
              { class: "orc-user-flair" },
              globalThis.RedditClassicCore.stripFlairEmoji(comment.author_flair_text)
            )
          : null,
        " ",
        element(
          "span",
          { class: "orc-comment-score" },
          globalThis.RedditClassicCore.pluralize(comment.score, "point")
        ),
        " ",
        element(
          "time",
          {
            datetime: new Date(comment.created_utc * 1000).toISOString(),
            title: new Date(comment.created_utc * 1000).toLocaleString()
          },
          globalThis.RedditClassicCore.formatRelativeTime(comment.created_utc)
        ),
        comment.stickied
          ? element("span", { class: "orc-stickied-tagline" }, " - stickied comment")
          : null
      ),
      buildMarkdown(comment.body_html || escapeAsParagraph(comment.body || "")),
      buildFlatList([
        ["permalink", comment.permalink],
        ["embed", `${comment.permalink}?context=3`],
        ["save", loginUrl()],
        ["parent", `${comment.permalink}?context=1`],
        ["report", loginUrl()],
        ["reply", loginUrl()]
      ]),
      replies.length
        ? element(
            "div",
            { class: "orc-child" },
            ...replies.map((reply) => buildCommentNode(reply, route)).filter(Boolean)
          )
        : null
    )
  );

  return commentElement;
}

function buildPost(post, rank, expandedPage) {
  const core = globalThis.RedditClassicCore;
  const titleUrl =
    core.safeHttpUrl(post.is_self ? post.permalink : post.url) ||
    core.safeHttpUrl(post.permalink) ||
    "#";
  const commentUrl = core.safeHttpUrl(post.permalink) || "#";
  const domain = post.domain || core.domainFromUrl(post.url);
  const expando = getPostExpando(post, expandedPage);
  const classes = [
    "orc-thing",
    post.stickied ? "orc-stickied" : "",
    post.over_18 ? "orc-nsfw" : "",
    expandedPage ? "orc-single-post" : ""
  ]
    .filter(Boolean)
    .join(" ");

  const row = element(
    "article",
    {
      class: classes,
      id: `thing_t3_${post.id}`,
      "data-fullname": post.name || `t3_${post.id}`
    },
    element("span", { class: "orc-rank", "aria-hidden": "true" }, rank || ""),
    element(
      "div",
      { class: "orc-midcol", "aria-label": "Vote controls" },
      voteButton("up", post.permalink),
      element(
        "div",
        {
          class: "orc-score",
          title: `${core.formatNumber(post.score)} points`
        },
        core.formatScore(post.score)
      ),
      voteButton("down", post.permalink)
    ),
    expando
      ? element(
          "button",
          {
            class: "orc-expando-button",
            type: "button",
            "data-expando": post.id,
            "aria-expanded": expandedPage ? "true" : "false",
            "aria-label": expandedPage ? "Collapse post preview" : "Expand post preview"
          },
          expandedPage ? "−" : "+"
        )
      : null,
    buildThumbnail(post, titleUrl),
    element(
      "div",
      { class: "orc-entry" },
      element(
        "div",
        { class: "orc-title-line" },
        element(
          "a",
          {
            class: "orc-title",
            href: titleUrl,
            rel: isExternalUrl(titleUrl) ? "noopener noreferrer" : null
          },
          post.title || "[untitled]"
        ),
        post.link_flair_text
          ? element(
              "span",
              { class: "orc-link-flair" },
              core.stripFlairEmoji(post.link_flair_text)
            )
          : null,
        domain
          ? element(
              "span",
              { class: "orc-domain" },
              " (",
              element("a", { href: `/domain/${encodeURIComponent(domain)}/` }, domain),
              ")"
            )
          : null
      ),
      element(
        "p",
        { class: "orc-tagline" },
        post.stickied
          ? element("span", { class: "orc-stickied-tagline" }, "stickied post")
          : "submitted",
        post.stickied ? " " : ` ${core.formatRelativeTime(post.created_utc)} `,
        "by ",
        authorLink(post.author),
        post.author_flair_text
          ? element(
              "span",
              { class: "orc-user-flair" },
              core.stripFlairEmoji(post.author_flair_text)
            )
          : null,
        post.stickied ? ` ${core.formatRelativeTime(post.created_utc)}` : null
      ),
      buildFlatList([
        [
          core.pluralize(post.num_comments, "comment"),
          commentUrl,
          "orc-comments-link"
        ],
        ["share", `${commentUrl}?share=true`],
        ["save", loginUrl()],
        ["hide", loginUrl()],
        ["report", loginUrl()]
      ]),
      expando
        ? buildExpando(post, expando, expandedPage)
        : null
    )
  );

  return row;
}

function voteButton(direction, destination) {
  return element("a", {
    class: `orc-arrow orc-arrow-${direction}`,
    href: loginUrl(destination),
    "aria-label": direction === "up" ? "Upvote" : "Downvote",
    title: `${direction === "up" ? "upvote" : "downvote"} (login required)`
  });
}

function buildThumbnail(post, titleUrl) {
  const core = globalThis.RedditClassicCore;
  const thumbnail =
    typeof post.thumbnail === "string" && /^https?:\/\//i.test(post.thumbnail)
      ? core.safeHttpUrl(post.thumbnail)
      : null;

  if (thumbnail) {
    return element(
      "a",
      { class: "orc-thumbnail", href: titleUrl },
      element("img", {
        src: thumbnail,
        alt: "",
        loading: "lazy",
        referrerpolicy: "no-referrer"
      })
    );
  }

  if (post.is_self) {
    return element(
      "a",
      {
        class: "orc-thumbnail orc-thumbnail-self",
        href: core.safeHttpUrl(post.permalink) || "#",
        "aria-label": "Text post"
      },
      element("span", { "aria-hidden": "true" }, "T")
    );
  }

  return null;
}

function getPostExpando(post, expandedPage) {
  const core = globalThis.RedditClassicCore;
  if (post.selftext_html || (expandedPage && post.selftext)) {
    return { type: "markdown" };
  }

  const videoUrl = core.safeHttpUrl(post.secure_media?.reddit_video?.fallback_url);
  if (videoUrl) {
    return { type: "video", url: videoUrl };
  }

  if (post.is_gallery && post.media_metadata) {
    const images = Object.values(post.media_metadata)
      .map((item) => core.safeHttpUrl(item?.s?.u))
      .filter(Boolean);
    if (images.length) {
      return { type: "gallery", images };
    }
  }

  const preview = core.safeHttpUrl(post.preview?.images?.[0]?.source?.url);
  const direct = core.safeHttpUrl(post.url);
  if (
    preview ||
    post.post_hint === "image" ||
    /\.(?:avif|gif|jpe?g|png|webp)(?:$|\?)/i.test(direct || "")
  ) {
    return { type: "image", url: preview || direct };
  }

  return null;
}

function buildExpando(post, expando, visible) {
  const container = element("div", {
    class: "orc-expando",
    "data-expando-panel": post.id,
    hidden: visible ? null : ""
  });

  if (expando.type === "markdown") {
    container.append(
      buildMarkdown(post.selftext_html || escapeAsParagraph(post.selftext || ""))
    );
  } else if (expando.type === "video") {
    container.append(
      element("video", {
        controls: "",
        preload: "metadata",
        src: expando.url,
        poster:
          globalThis.RedditClassicCore.safeHttpUrl(
            post.preview?.images?.[0]?.source?.url
          ) || null
      })
    );
  } else if (expando.type === "gallery") {
    container.append(
      element(
        "div",
        { class: "orc-gallery" },
        ...expando.images.map((url) =>
          element("img", { src: url, alt: "", loading: "lazy" })
        )
      )
    );
  } else {
    container.append(
      element("img", {
        class: "orc-preview-image",
        src: expando.url,
        alt: post.title || "",
        loading: "lazy"
      })
    );
  }

  return container;
}

function buildFlatList(items) {
  return element(
    "ul",
    { class: "orc-flat-list" },
    ...items.map(([label, href, className]) =>
      element(
        "li",
        null,
        element("a", { class: className || "", href: href || "#" }, label)
      )
    )
  );
}

function authorLink(author) {
  if (!author || author === "[deleted]") {
    return element("span", { class: "orc-deleted-author" }, "[deleted]");
  }

  return element(
    "a",
    { class: "orc-author", href: `/user/${encodeURIComponent(author)}/` },
    author
  );
}

function buildMarkdown(encodedHtml, extraClass = "") {
  const wrapper = element("div", {
    class: ["orc-md", extraClass].filter(Boolean).join(" ")
  });
  const html = decodeRedditHtml(encodedHtml);
  const parsed = new DOMParser().parseFromString(html, "text/html");

  parsed
    .querySelectorAll(
      "script, style, form, iframe, object, embed, link, meta, base, input, button"
    )
    .forEach((node) => node.remove());

  parsed.querySelectorAll("*").forEach((node) => {
    for (const attribute of [...node.attributes]) {
      if (attribute.name.toLowerCase().startsWith("on")) {
        node.removeAttribute(attribute.name);
      }
    }

    if (node.matches("a[href]")) {
      const safe = globalThis.RedditClassicCore.safeHttpUrl(
        node.getAttribute("href")
      );
      if (safe) {
        node.setAttribute("href", safe);
        if (isExternalUrl(safe)) {
          node.setAttribute("rel", "noopener noreferrer");
        }
      } else {
        node.removeAttribute("href");
      }
    }

    if (node.matches("img[src]")) {
      const safe = globalThis.RedditClassicCore.safeHttpUrl(
        node.getAttribute("src")
      );
      if (safe) {
        node.setAttribute("src", safe);
        node.setAttribute("loading", "lazy");
      } else {
        node.remove();
      }
    }
  });

  const markdown = parsed.querySelector(".md") || parsed.body;
  wrapper.append(...[...markdown.childNodes].map((node) => document.importNode(node, true)));
  return wrapper;
}

function decodeRedditHtml(value) {
  const source = String(value || "");
  if (!/&(?:#\d{1,7}|#x[0-9a-f]{1,6}|amp|lt|gt|quot|apos|nbsp);/i.test(source)) {
    return source;
  }

  const namedEntities = {
    amp: "&",
    apos: "'",
    gt: ">",
    lt: "<",
    nbsp: "\u00a0",
    quot: "\""
  };

  return source.replace(
    /&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|lt|gt|quot|apos|nbsp));/gi,
    (entity, decimal, hexadecimal, named) => {
      const codePoint = decimal
        ? Number.parseInt(decimal, 10)
        : hexadecimal
          ? Number.parseInt(hexadecimal, 16)
          : null;

      if (codePoint !== null) {
        return codePoint <= 0x10ffff &&
          !(codePoint >= 0xd800 && codePoint <= 0xdfff)
          ? String.fromCodePoint(codePoint)
          : entity;
      }

      return namedEntities[named.toLowerCase()] || entity;
    }
  );
}

function escapeAsParagraph(value) {
  const paragraph = document.createElement("p");
  paragraph.textContent = String(value || "");
  return paragraph.outerHTML;
}

function installInteractions(root) {
  root.addEventListener("click", (event) => {
    const showCurrent = event.target.closest("[data-show-current]");
    if (showCurrent) {
      event.preventDefault();
      showNewReddit();
      return;
    }

    const expandoButton = event.target.closest("[data-expando]");
    if (expandoButton) {
      event.preventDefault();
      toggleExpando(root, expandoButton);
      return;
    }

    const collapseButton = event.target.closest("[data-collapse-comment]");
    if (collapseButton) {
      event.preventDefault();
      toggleComment(collapseButton);
      return;
    }

    const moreComments = event.target.closest("[data-load-more]");
    if (moreComments) {
      event.preventDefault();
      loadMoreComments(moreComments);
    }
  });

  root.addEventListener("change", (event) => {
    const form = event.target.closest("[data-comment-sort]");
    if (!form || event.target.name !== "sort") {
      return;
    }

    const url = new URL(globalThis.location.href);
    url.searchParams.set("sort", event.target.value);
    navigateClassic(url.href);
  });

  root.addEventListener("submit", (event) => {
    const form = event.target.closest(".orc-search");
    if (!form) {
      return;
    }

    event.preventDefault();
    const url = new URL(form.action, globalThis.location.origin);
    const data = new FormData(form);
    for (const [name, value] of data) {
      url.searchParams.set(name, String(value));
    }
    navigateClassic(url.href);
  });
}

function installClassicNavigationInterceptor() {
  if (classicNavigationInterceptorInstalled) {
    return;
  }
  classicNavigationInterceptorInstalled = true;

  globalThis.addEventListener(
    "click",
    (event) => {
      if (
        !document.documentElement.classList.contains("reddit-classic-active") ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }

      const target = event.target instanceof Element ? event.target : null;
      const anchor = target?.closest("#reddit-classic-root a[href]");
      if (
        !anchor ||
        anchor.hasAttribute("download") ||
        (anchor.target && anchor.target !== "_self")
      ) {
        return;
      }

      if (anchor.matches("[data-load-more]")) {
        event.preventDefault();
        event.stopImmediatePropagation();
        loadMoreComments(anchor);
        return;
      }

      const url = new URL(anchor.href, globalThis.location.href);
      if (url.origin !== globalThis.location.origin) {
        return;
      }

      if (
        url.pathname === globalThis.location.pathname &&
        url.search === globalThis.location.search &&
        url.hash
      ) {
        return;
      }

      event.preventDefault();
      event.stopImmediatePropagation();
      if (globalThis.RedditClassicCore.parseRedditRoute(url.href)) {
        navigateClassic(url.href);
      } else {
        leaveClassic(url.href);
      }
    },
    true
  );
}

function installHistoryNavigation() {
  globalThis.addEventListener(
    "popstate",
    (event) => {
      if (
        !document.documentElement.classList.contains("reddit-classic-active")
      ) {
        return;
      }

      event.stopImmediatePropagation();
      const route = globalThis.RedditClassicCore?.parseRedditRoute(
        globalThis.location.href
      );
      if (!route) {
        globalThis.location.reload();
        return;
      }

      navigateClassic(globalThis.location.href, {
        historyMode: "none",
        scrollY: event.state?.scrollY || 0
      });
    },
    true
  );
}

function leaveClassic(url) {
  activeNavigation?.controller.abort();
  globalThis.location.assign(url);
}

function showNewReddit() {
  activeNavigation?.controller.abort();
  const target =
    globalThis.RedditClassicCore.cleanRedditUrl(globalThis.location.href) ||
    globalThis.location.href;

  try {
    sessionStorage.setItem(BYPASS_STORAGE_KEY, target);
  } catch (error) {
    console.warn("Reddit Classic could not persist the one-time bypass.", error);
  }

  globalThis.location.reload();
}

function shouldBypassClassic() {
  try {
    const bypassUrl = sessionStorage.getItem(BYPASS_STORAGE_KEY);
    sessionStorage.removeItem(BYPASS_STORAGE_KEY);
    const currentUrl =
      globalThis.RedditClassicCore?.cleanRedditUrl(globalThis.location.href) ||
      globalThis.location.href;
    return bypassUrl === currentUrl;
  } catch (error) {
    console.warn("Reddit Classic could not read the one-time bypass.", error);
    return false;
  }
}

async function loadMoreComments(link) {
  const container = link.closest("[data-more-container]");
  const childIds = (link.dataset.children || "").split(",").filter(Boolean);
  const route = {
    kind: "comments",
    postId: link.dataset.postId,
    subreddit: link.dataset.subreddit,
    sort: link.dataset.sort || "confidence"
  };

  if (!container || !route.postId || !route.subreddit || childIds.length === 0) {
    return;
  }

  const originalText = link.textContent;
  link.textContent = "loading more comments...";
  link.setAttribute("aria-disabled", "true");
  container.classList.add("orc-more-loading");

  try {
    const things = [];
    for (let index = 0; index < childIds.length; index += 100) {
      const batch = childIds.slice(index, index + 100);
      things.push(...(await fetchMoreChildren(route, batch)));
    }

    const nested = globalThis.RedditClassicCore.nestCommentThings(things);
    const rendered = nested
      .map((thing) => buildCommentNode(thing, route))
      .filter(Boolean);
    if (rendered.length === 0) {
      throw new Error("Reddit returned no additional comments.");
    }

    container.replaceWith(...rendered);
  } catch (error) {
    console.error("Reddit Classic could not load more comments.", error);
    container.classList.remove("orc-more-loading");
    container.classList.add("orc-more-error");
    link.textContent = `${originalText} — retry`;
    link.removeAttribute("aria-disabled");
    link.title = error.message;
  }
}

async function fetchMoreChildren(route, childIds) {
  const params = new URLSearchParams({
    api_type: "json",
    link_id: `t3_${route.postId}`,
    children: childIds.join(","),
    limit_children: "false",
    sort: route.sort,
    raw_json: "1"
  });
  const response = await fetch(`/api/morechildren.json?${params}`, {
    credentials: "include",
    headers: {
      Accept: "application/json"
    }
  });

  if (!response.ok) {
    throw new Error(`Reddit returned HTTP ${response.status} for more comments.`);
  }

  const payload = await response.json();
  const errors = payload?.json?.errors;
  if (Array.isArray(errors) && errors.length > 0) {
    throw new Error(`Reddit rejected the request: ${errors[0].join(" ")}`);
  }

  const things = payload?.json?.data?.things;
  if (!Array.isArray(things)) {
    throw new Error("Reddit returned an invalid more-comments response.");
  }

  return things;
}

function toggleExpando(root, button) {
  const id = button.dataset.expando;
  const panel = root.querySelector(`[data-expando-panel="${CSS.escape(id)}"]`);
  if (!panel) {
    return;
  }

  const willOpen = panel.hidden;
  panel.hidden = !willOpen;
  button.textContent = willOpen ? "−" : "+";
  button.setAttribute("aria-expanded", String(willOpen));
  button.setAttribute(
    "aria-label",
    willOpen ? "Collapse post preview" : "Expand post preview"
  );
}

function toggleComment(button) {
  const comment = button.closest(".orc-comment");
  if (!comment) {
    return;
  }

  const entry = button.closest(".orc-comment-entry");
  const body = entry?.querySelector(":scope > .orc-md");
  const actions = entry?.querySelector(":scope > .orc-flat-list");
  const child = entry?.querySelector(":scope > .orc-child");
  const collapsed = button.getAttribute("aria-expanded") === "false";

  for (const target of [body, actions, child]) {
    if (target) {
      target.hidden = !collapsed;
    }
  }

  comment.classList.toggle("orc-comment-collapsed", !collapsed);
  button.textContent = collapsed ? "[–]" : "[+]";
  button.setAttribute("aria-expanded", String(collapsed));
}

function renderFatalError(root, route, error) {
  root.replaceChildren(
    buildHeader(route),
    element(
      "main",
      { class: "orc-content orc-fatal" },
      element("h1", null, "Reddit Classic could not load this page"),
      element("p", null, error?.message || "An unknown error occurred."),
      element(
        "button",
        {
          type: "button",
          class: "orc-native-button",
          "data-show-current": "true"
        },
        "Show current Reddit"
      )
    )
  );
}

function buildFooter() {
  return element(
    "footer",
    { class: "orc-footer" },
    element(
      "nav",
      { "aria-label": "Reddit information" },
      element("a", { href: "https://www.redditinc.com/policies/content-policy" }, "content policy"),
      separator("|"),
      element("a", { href: "https://www.reddit.com/policies/privacy-policy" }, "privacy policy"),
      separator("|"),
      element("a", { href: "https://www.redditinc.com/policies/user-agreement" }, "user agreement")
    ),
    element("p", null, "Reddit Classic changes presentation only. Content remains provided by Reddit.")
  );
}

function buildDocumentTitle(route, payload, community) {
  if (route.kind === "comments") {
    const title = payload?.[0]?.data?.children?.[0]?.data?.title;
    return title ? `${title} : ${route.subreddit}` : `comments : ${route.subreddit}`;
  }

  if (route.kind === "search") {
    return `search results - ${route.query} : ${route.subreddit}`;
  }

  return `${community?.title || route.subreddit} : ${route.subreddit}`;
}

function loginUrl(destination = globalThis.location.href) {
  const target = globalThis.RedditClassicCore.cleanRedditUrl(
    destination,
    globalThis.location.origin
  );
  return `/login/?dest=${encodeURIComponent(target || globalThis.location.href)}`;
}

function isExternalUrl(value) {
  try {
    return new URL(value, globalThis.location.origin).origin !== globalThis.location.origin;
  } catch {
    return false;
  }
}

function activateClassicView() {
  document.documentElement.classList.remove(
    "reddit-classic-loading",
    "reddit-classic-passthrough"
  );
  document.documentElement.classList.add("reddit-classic-active");
}

function revealCurrentReddit() {
  document.documentElement.classList.remove(
    "reddit-classic-loading",
    "reddit-classic-active"
  );
  document.documentElement.classList.add("reddit-classic-passthrough");
}

function element(tagName, attributes, ...children) {
  const node = document.createElement(tagName);

  for (const [name, value] of Object.entries(attributes || {})) {
    if (value === null || value === undefined || value === false) {
      continue;
    }

    if (name === "class") {
      node.className = value;
    } else if (value === true) {
      node.setAttribute(name, "");
    } else {
      node.setAttribute(name, value);
    }
  }

  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) {
      continue;
    }
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }

  return node;
}
