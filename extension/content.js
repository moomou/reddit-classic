"use strict";

document.documentElement.classList.add("reddit-classic-loading");
const EXTENSION_VERSION = browser.runtime.getManifest().version;
const PAGE_CACHE_LIMIT = 8;
const NATIVE_DOCUMENT_URL = globalThis.location.href;
const pageCache = new Map();
const communityCache = new Map();
let classicNavigationInterceptorInstalled = false;
let classicRoot = null;
let activeNavigation = null;
let navigationSequence = 0;
let currentPage = null;
let nativeLoad = null;

installClassicNavigationInterceptor();
installHistoryNavigation();

(async function startRedditClassic() {
  const core = globalThis.RedditClassicCore;
  const route = core?.parseRedditRoute(globalThis.location.href);

  if (!core || !route) {
    revealUnsupportedReddit();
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

function waitForNativeDocument(signal) {
  if (document.readyState !== "loading") {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const finish = (error) => {
      document.removeEventListener("DOMContentLoaded", ready);
      signal?.removeEventListener("abort", abort);
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    };
    const ready = () => finish();
    const abort = () => finish(signal.reason);
    document.addEventListener("DOMContentLoaded", ready, { once: true });
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) {
      abort();
    }
  });
}

async function fetchPageData(apiUrl, signal, route, pageUrl, refresh = false) {
  const page = await fetchNativePageData(route, pageUrl, signal, refresh);
  if (page) {
    return page;
  }

  const response = await fetch(apiUrl, {
    credentials: "include",
    headers: {
      Accept: "application/json"
    },
    signal
  });

  if (response.status === 403) {
    throw new Error(
      "Reddit delivered no readable content, and its JSON API returned HTTP 403. " +
      "The classic view stays active. Reddit may require sign-in or a security check."
    );
  }

  if (!response.ok) {
    throw new Error(`Reddit returned HTTP ${response.status} for the page data.`);
  }

  const data = await response.json();
  signal?.throwIfAborted();
  return { data, source: "json" };
}

function parseNativeHtml(html) {
  let parsed = new DOMParser().parseFromString(html, "text/html");
  if (parsed.documentElement?.localName !== "html") {
    parsed = new DOMParser().parseFromString(
      `<!doctype html><html><head></head><body>${html}</body></html>`,
      "text/html"
    );
  }
  return globalThis.RedditClassicCore.preparePageDocument(parsed);
}

async function fetchNativePageData(route, pageUrl, signal, refresh = false) {
  signal?.throwIfAborted();
  const core = globalThis.RedditClassicCore;
  const target = new URL(core.buildPageUrl(pageUrl));
  const original = new URL(core.cleanRedditUrl(NATIVE_DOCUMENT_URL));
  target.hash = "";
  original.hash = "";
  let nativeDocument = document;

  if (refresh || target.href !== original.href) {
    const response = await fetch(target.href, {
      credentials: "include",
      headers: { Accept: "text/html" },
      cache: refresh ? "reload" : "default",
      signal
    });
    if (!response.ok) {
      throw new Error(`Reddit returned HTTP ${response.status} while loading the page.`);
    }
    if (response.url && route.kind === "listing") {
      const delivered = new URL(response.url);
      const changedContext = ["sort", "t", "after", "before", "cursor"].some(
        (key) => delivered.searchParams.get(key) !== target.searchParams.get(key)
      );
      if (delivered.origin !== target.origin ||
          delivered.pathname.toLowerCase() !== target.pathname.toLowerCase() || changedContext) {
        throw new Error("Reddit redirected away from the requested listing. The classic view will not substitute a different feed.");
      }
    }
    nativeDocument = parseNativeHtml(await response.text());
  }

  if (nativeDocument === document) {
    await waitForNativeDocument(signal);
  }
  const read = () => {
    const snapshot = core.preparePageDocument(nativeDocument);
    const data = core.readPageData(snapshot, route, target.href);
    const initial = !data && core.readPageLoaders(snapshot, route, target.href).find(
      (loader) => loader.kind === "feed"
    );
    return data || initial ? {
      data, source: "page", document: snapshot, url: target.href, loadedPartials: new Set()
    } : null;
  };
  let result = read();
  if (!result && nativeDocument === document && document.querySelector("shreddit-app")) {
    result = await waitForNativePageData(read, signal);
  }
  signal?.throwIfAborted();
  if (result && route.kind !== "comments") {
    while ((result.data?.data.children.length ?? 0) < core.LISTING_PAGE_SIZE) {
      signal?.throwIfAborted();
      const loader = core.readPageLoaders(result.document, route, target.href).find(
        (item) => item.kind === "feed" && !result.loadedPartials.has(item.requestKey || item.url)
      );
      if (!loader) {
        break;
      }
      try {
        result = await fetchNativeFragment(result, route, loader.key, signal);
      } catch (error) {
        if (error.name === "AbortError" || !result.data) {
          throw error;
        }
        signal?.throwIfAborted();
        console.error("Reddit Classic could not finish loading the page's posts.", error);
        const count = result.data.data.children.length;
        result.nativeError = `Only ${core.pluralize(count, "post")} loaded. ` +
          `More posts could not load: ${error.message} Use next to retry.`;
        break;
      }
    }
  }
  if (result && route.kind === "comments") {
    const postName = `t3_${route.postId}`;
    const hasComments = (data) =>
      Boolean(data?.[1]?.data?.children?.some((thing) => thing.kind === "t1"));
    const findInitialCommentsLoader = (doc) =>
      core.readPageLoaders(doc, route, target.href).find(
        (loader) => loader.kind === "comments" &&
          loader.parentId?.toLowerCase() === postName
      );
    if (!hasComments(result.data) && !findInitialCommentsLoader(result.document) &&
        nativeDocument === document && document.querySelector("shreddit-app") &&
        document.querySelector('suspense-placeholder[name^="TopComments"]')) {
      const hydrated = await waitForNativePageData(() => {
        const next = read();
        return next && (hasComments(next.data) || findInitialCommentsLoader(next.document))
          ? next
          : null;
      }, signal, 1500);
      if (hydrated) {
        result = hydrated;
      }
    }
    if (!hasComments(result.data)) {
      let initial = findInitialCommentsLoader(result.document);
      if (!initial) {
        const post = result.data[0].data.children[0].data;
        const expectsComments = (post.num_comments === null || post.num_comments > 0) &&
          Boolean(
            post.num_comments > 0 ||
            result.document.querySelector(
              'suspense-placeholder[name^="TopComments"], shreddit-comment-tree, [id^="comment-tree-content-anchor-"]'
            )
          );
        const fallbackUrl = expectsComments
          ? core.buildCommentsPartialUrl(route, target.href)
          : null;
        if (fallbackUrl) {
          const partial = result.document.createElement("faceplate-partial");
          partial.setAttribute("src", fallbackUrl);
          const anchor =
            result.document.querySelector('suspense-placeholder[name^="TopComments"]') ||
            result.document.querySelector(`[id="comment-tree-content-anchor-${route.postId}"]`) ||
            [...result.document.querySelectorAll("shreddit-comment-tree")].find((tree) => {
              const treePost = tree.getAttribute("post-id") || tree.getAttribute("postid") || tree.getAttribute("postId");
              return !treePost || treePost.toLowerCase() === postName;
            });
          if (anchor) {
            anchor.replaceWith(partial);
          } else {
            result.document.body.append(partial);
          }
          result.data = core.readPageData(result.document, route, target.href);
          initial = findInitialCommentsLoader(result.document);
        }
      }
      if (initial) {
        try {
          result = await fetchNativeFragment(result, route, initial.key, signal);
        } catch (error) {
          if (error.name === "AbortError") {
            throw error;
          }
          console.error("Reddit Classic could not load the page's comments.", error);
          result.nativeError = `Comments could not load: ${error.message} Use load more comments to retry.`;
        }
      }
    }
  }
  return result;
}

function pageThingNames(data) {
  const pending = (Array.isArray(data) ? data : [data])
    .flatMap((listing) => listing?.data?.children || []);
  const names = new Set();
  while (pending.length) {
    const thing = pending.pop();
    if (thing?.kind === "t1" || thing?.kind === "t3") {
      names.add(thing.data.name);
      pending.push(...(thing.data.replies?.data?.children || []));
    }
  }
  return names;
}

async function fetchNativeFragment(page, route, key, signal) {
  signal?.throwIfAborted();
  const core = globalThis.RedditClassicCore;
  const snapshot = core.preparePageDocument(page.document);
  const loader = core.readPageLoaders(snapshot, route, page.url).find((item) => item.key === key);
  const requestKey = loader ? (loader.requestKey || loader.url) : null;
  if (!loader || page.loadedPartials.has(requestKey)) {
    throw new Error("This page loader is no longer available. Reload the classic page to retry.");
  }
  const method = loader.method || "GET";
  const headers = { Accept: "text/vnd.reddit.partial+html, text/html;q=0.9" };
  const fetchOptions = {
    credentials: "include",
    headers,
    signal
  };
  if (method === "POST") {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    fetchOptions.method = "POST";
    fetchOptions.body = loader.body || "";
  }
  const response = await fetch(loader.url, fetchOptions);
  if (!response.ok) {
    throw new Error(`Reddit returned HTTP ${response.status} while loading more ${loader.kind === "feed" ? "posts" : loader.kind}.`);
  }
  if (response.url && response.url !== loader.url) {
    throw new Error("Reddit redirected the page loader. The classic view will not substitute content from another feed.");
  }
  const contentType = response.headers?.get("content-type");
  if (contentType && !/^(text\/(?:html|vnd\.reddit\.partial\+html)|application\/xhtml\+xml)(?:;|$)/i.test(contentType)) {
    throw new Error("Reddit returned a non-HTML response for the page loader.");
  }
  const fragment = parseNativeHtml(response.status === 204 ? "" : await response.text());
  signal?.throwIfAborted();
  if (fragment.querySelector("shreddit-interstitial")) {
    throw new Error("Reddit requires sign-in or a security check before loading more content.");
  }
  const scope = fragment.createElement("div");
  scope.setAttribute("data-reddit-classic-partial", loader.kind);
  scope.append(...fragment.body.childNodes);
  fragment.body.append(scope);
  const incoming = loader.kind === "feed" ? core.readPageData(fragment, route, page.url) : null;
  loader.element.replaceWith(
    ...[...fragment.body.childNodes].map((node) => snapshot.importNode(node, true))
  );
  const emptyFeed = page.emptyFeed ||
    (!page.data && loader.kind === "feed" && response.status === 204);
  const read = () => {
    if (route.kind === "comments") {
      return core.readPageData(snapshot, route, page.url);
    }
    const previous = page.data?.data;
    if (!previous && !incoming && !emptyFeed) {
      return null;
    }
    // Continuation placeholders need not follow the posts they paginate.
    const children = [...(previous?.children || [])];
    const seen = new Set(children.map((thing) => thing.data.name));
    for (const thing of incoming?.data.children || []) {
      if (!seen.has(thing.data.name)) {
        seen.add(thing.data.name);
        children.push(thing);
      }
    }
    return {
      kind: "Listing",
      data: {
        ...previous,
        ...(loader.kind === "feed" ? incoming?.data || { after: null, native_next: null } : {}),
        children,
        dist: children.length,
        before: previous ? previous.before : incoming?.data.before || null,
        native_previous: previous ? previous.native_previous : incoming?.data.native_previous || null,
        native_more: core.readPageLoaders(snapshot, route, page.url)
          .filter((item) => item.kind === "feed")
          .map(({ key, url }) => ({ key, url }))
      }
    };
  };
  const data = read();
  const previousNames = pageThingNames(page.data);
  const additional = data && [...pageThingNames(data)].some((name) => !previousNames.has(name));
  const previousLoaders = new Set(core.readPageLoaders(page.document, route, page.url).map((item) => item.key));
  const nextLoaders = core.readPageLoaders(snapshot, route, page.url);
  const nextComments = loader.kind === "comments" && nextLoaders.some((item) => {
    const itemRequestKey = item.requestKey || item.url;
    return item.kind === "comments" && !previousLoaders.has(item.key) &&
      itemRequestKey !== requestKey && !page.loadedPartials.has(itemRequestKey);
  });
  const emptyCommentTree = loader.kind === "comments" &&
    !page.data?.[1]?.data?.children?.some((thing) => thing.kind === "t1") &&
    [...fragment.querySelectorAll("shreddit-comment-tree")].some((tree) => {
      const treePost = tree.getAttribute("post-id") || tree.getAttribute("postid") || tree.getAttribute("postId");
      return !treePost || treePost.toLowerCase() === `t3_${route.postId}`;
    });
  const community = loader.kind === "community" && core.readCommunityData(fragment, route);
  if (!data || (!additional && !nextComments && !emptyCommentTree && !community && response.status !== 204)) {
    throw new Error("Reddit's page loader returned no additional readable content.");
  }
  const loadedPartials = new Set([...page.loadedPartials, requestKey]);
  for (const next of nextLoaders) {
    if (loadedPartials.has(next.requestKey || next.url)) {
      console.warn("Reddit repeated a page loader; ignoring the repeated link.");
      next.element.remove();
    }
  }
  return {
    ...page,
    data: read(),
    document: snapshot,
    loadedPartials,
    emptyFeed
  };
}

function waitForNativePageData(read, signal, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const finish = (error, data) => {
      observer.disconnect();
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
      if (error) {
        reject(error);
      } else {
        resolve(data);
      }
    };
    const abort = () => finish(signal.reason);
    const observer = new MutationObserver(() => {
      try {
        const data = read();
        if (data) {
          finish(null, data);
        }
      } catch (error) {
        finish(error);
      }
    });
    const timeout = setTimeout(() => finish(null, null), timeoutMs);
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        "post-title", "permalink", "score", "comment-count",
        "created-timestamp", "created", "thingid"
      ]
    });
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) {
      abort();
    }
  });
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
  { historyMode = "push", initial = false, scrollY = 0, refresh = false } = {}
) {
  const core = globalThis.RedditClassicCore;
  const cleanedUrl = core.buildPageUrl(destination, globalThis.location.origin);
  const route = cleanedUrl ? core.parseRedditRoute(cleanedUrl) : null;

  if (!route) {
    leaveClassic(destination);
    return false;
  }

  if (!classicRoot) {
    console.error("Reddit Classic cannot navigate before the classic view is ready.");
    return false;
  }

  cancelNativeLoad();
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
  if (refresh) {
    communityCache.delete(route.subreddit.toLowerCase());
  }

  try {
    const pageResult = await getPageData(
      apiUrl, navigation.controller.signal, route, targetUrl.href, refresh
    );
    const communityResult = await getCommunityData(route, navigation.controller.signal, pageResult);

    if (activeNavigation?.id !== navigation.id) {
      return false;
    }

    currentPage = { route, result: pageResult, url: targetUrl.href };
    updateHistory(targetUrl, historyMode, scrollY);
    renderApplication(
      classicRoot,
      route,
      pageResult.data,
      communityResult,
      targetUrl.href,
      pageResult.nativeError
    );
    document.title = buildDocumentTitle(route, pageResult.data, communityResult.data);
    globalThis.scrollTo(0, scrollY);
    return true;
  } catch (error) {
    if (error.name === "AbortError" || activeNavigation?.id !== navigation.id) {
      return false;
    }

    console.error("Reddit Classic could not render this page.", error);
    if (initial) {
      renderFatalError(classicRoot, route, error, targetUrl.href);
    } else {
      showNavigationError(error, targetUrl.href);
    }
    return false;
  } finally {
    if (activeNavigation?.id === navigation.id) {
      activeNavigation = null;
      setNavigationPending(false);
    }
  }
}

async function getPageData(apiUrl, signal, route, pageUrl, refresh = false) {
  signal?.throwIfAborted();
  const url = new URL(globalThis.RedditClassicCore.buildPageUrl(pageUrl));
  url.hash = "";
  const cacheKey = url.href;
  if (refresh) {
    pageCache.delete(cacheKey);
  }
  if (pageCache.has(cacheKey)) {
    return pageCache.get(cacheKey);
  }

  const data = await fetchPageData(apiUrl, signal, route, pageUrl, refresh);
  signal?.throwIfAborted();
  setBoundedCache(pageCache, cacheKey, data);
  return data;
}

async function getCommunityData(route, signal, page) {
  const core = globalThis.RedditClassicCore;
  if (page.source === "page") {
    let data = core.readCommunityData(page.document, route);
    const loader = core.readPageLoaders(page.document, route, page.url).find(
      (item) => item.kind === "community"
    );
    if (loader) {
      try {
        const updated = await fetchNativeFragment(page, route, loader.key, signal);
        signal?.throwIfAborted();
        Object.assign(page, updated);
        data = core.readCommunityData(page.document, route);
      } catch (error) {
        if (error.name === "AbortError") {
          throw error;
        }
        console.error("Reddit Classic could not load the page's community details.", error);
        return { data, error: `Community details could not load: ${error.message}` };
      }
    }
    return { data, error: null };
  }
  const cacheKey = route.subreddit.toLowerCase();
  if (communityCache.has(cacheKey)) {
    return communityCache.get(cacheKey);
  }

  const result = await fetchCommunity(route.subreddit, signal);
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

function showNavigationError(error, destination) {
  if (!classicRoot) {
    return;
  }

  const notice = element(
    "div",
    {
      class: "orc-navigation-error",
      role: "alert"
    },
    `Couldn't load that page: ${error.message} `,
    buildRetryButton(destination)
  );
  classicRoot.prepend(notice);
}

function clearNavigationError() {
  classicRoot?.querySelector(".orc-navigation-error")?.remove();
}

function buildRetryButton(destination) {
  return element(
    "button",
    {
      type: "button",
      class: "orc-native-button",
      "data-retry-classic": destination
    },
    "Retry in classic view"
  );
}

async function retryClassic(destination) {
  const core = globalThis.RedditClassicCore;
  const cleanedUrl = core.cleanRedditUrl(destination, globalThis.location.origin);
  const route = cleanedUrl ? core.parseRedditRoute(cleanedUrl) : null;
  if (!route || !classicRoot) {
    console.error("Reddit Classic cannot retry an unsupported or uninitialized page.");
    return false;
  }

  const target = new URL(cleanedUrl);
  const current = new URL(core.cleanRedditUrl(globalThis.location.href));
  target.hash = "";
  current.hash = "";
  const samePage = target.href === current.href;

  return navigateClassic(cleanedUrl, {
    historyMode: samePage ? "replace" : "push",
    initial: Boolean(classicRoot.querySelector(".orc-fatal")),
    scrollY: samePage ? globalThis.scrollY : 0,
    refresh: true
  });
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

function renderApplication(root, route, pageData, communityResult, pageUrl, pageError) {
  const community = communityResult.data;
  const content =
    route.kind === "comments"
      ? buildCommentsPage(route, pageData)
      : buildListingPage(route, pageData, pageUrl);

  if (pageError) {
    content.prepend(
      element(
        "div",
        { class: "orc-infobar", role: "alert" },
        pageError
      )
    );
  }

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
    ["hot", "hot", `${subredditPath}/hot/`],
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
        " in seconds."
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
        Number.isFinite(community?.subscribers)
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
      Number.isFinite(community?.accounts_active)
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
      Number.isFinite(community?.weekly_active_users)
        ? element(
            "p",
            { class: "orc-weekly-active" },
            `${globalThis.RedditClassicCore.formatNumber(community.weekly_active_users)} weekly active users`
          )
        : null,
      Number.isFinite(community?.weekly_contributions)
        ? element(
            "p",
            { class: "orc-weekly-contributions" },
            `${globalThis.RedditClassicCore.formatNumber(community.weekly_contributions)} weekly contributions`
          )
        : null,
      community?.public_description
        ? element("p", { class: "orc-public-description" }, community.public_description)
        : null,
      community?.description_html
        ? buildMarkdown(community.description_html, "orc-sidebar-description")
        : null,
      Number.isFinite(community?.created_utc)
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
  const urls = Object.hasOwn(listing, "native_more")
    ? { previous: listing.native_previous, next: listing.native_next }
    : globalThis.RedditClassicCore.buildPaginationUrls(pageUrl, listing);
  const more = !urls.next ? listing.native_more?.[0] : null;

  if (!urls.previous && !urls.next && !more) {
    return element("div", { class: "orc-nav-buttons orc-nav-buttons-empty" });
  }

  return element(
    "nav",
    { class: "orc-nav-buttons", "aria-label": "Listing pages" },
    "view more: ",
    urls.previous
      ? element("a", { href: urls.previous, rel: "prev" }, "‹ prev")
      : null,
    urls.previous && (urls.next || more) ? separator(" ") : null,
    urls.next ? element("a", { href: urls.next, rel: "next" }, "next ›") : null,
    more
      ? element(
          "button",
          {
            type: "button",
            class: "orc-native-button",
            "data-native-more": more.key,
            "aria-label": "Load more posts"
          },
          "next ›"
        )
      : null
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
          Number.isFinite(post.num_comments)
            ? `all ${commentCountLabel(post.num_comments)}`
            : "comments"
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
    const count = Number.isFinite(node.data.count) ? node.data.count : node.data.children?.length;
    return element(
      "div",
      {
        class: "orc-more-comments",
        "data-more-container": "true",
        "data-native-loader": node.data.native_key || null
      },
      element(
        "a",
        {
          href: `/r/${encodeURIComponent(route.subreddit)}/comments/${encodeURIComponent(
            route.postId
          )}/`,
          "data-load-more": "true",
          "data-native-more": node.data.native_key || null,
          "data-children": (node.data.children || []).join(","),
          "data-post-id": route.postId,
          "data-subreddit": route.subreddit,
          "data-sort": route.sort
        },
        Number.isFinite(count)
          ? `load more comments (${
              node.data.parent_id?.toLowerCase() === `t3_${route.postId}`
                ? globalThis.RedditClassicCore.pluralize(count, "comment")
                : globalThis.RedditClassicCore.pluralize(count, "reply", "replies")
            })`
          : "load more comments"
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
      id: `thing_t1_${comment.id}`,
      "data-fullname": comment.name || `t1_${comment.id}`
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
          Number.isFinite(comment.score)
            ? globalThis.RedditClassicCore.pluralize(comment.score, "point")
            : "score unavailable"
        ),
        " ",
        buildTimestamp(comment.created_utc),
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
          title: Number.isFinite(post.score)
            ? `${core.formatNumber(post.score)} points`
            : "Score unavailable"
        },
        Number.isFinite(post.score) ? core.formatScore(post.score) : "?"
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
        " ",
        post.stickied ? null : buildTimestamp(post.created_utc),
        post.stickied ? null : " ",
        "by ",
        authorLink(post.author),
        post.author_flair_text
          ? element(
              "span",
              { class: "orc-user-flair" },
              core.stripFlairEmoji(post.author_flair_text)
            )
          : null,
        post.stickied ? " " : null,
        post.stickied ? buildTimestamp(post.created_utc) : null
      ),
      buildFlatList([
        [
          commentCountLabel(post.num_comments),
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

  if (post.is_gallery) {
    const sources = post.media_metadata
      ? Object.values(post.media_metadata).map((item) => item?.s?.u)
      : (post.preview?.images || []).map((item) => item?.source?.url);
    const images = sources
      .map((url) => core.safeHttpUrl(url))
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
  if (author === null || author === undefined) {
    return element("span", { class: "orc-deleted-author" }, "author unavailable");
  }
  if (!author || author === "[deleted]") {
    return element("span", { class: "orc-deleted-author" }, "[deleted]");
  }

  return element(
    "a",
    { class: "orc-author", href: `/user/${encodeURIComponent(author)}/` },
    author
  );
}

function commentCountLabel(count) {
  return Number.isFinite(count)
    ? globalThis.RedditClassicCore.pluralize(count, "comment")
    : "comments";
}

function buildTimestamp(timestamp) {
  if (!Number.isFinite(timestamp)) {
    return element("span", null, "time unavailable");
  }
  const date = new Date(timestamp * 1000);
  return element(
    "time",
    { datetime: date.toISOString(), title: date.toLocaleString() },
    globalThis.RedditClassicCore.formatRelativeTime(timestamp)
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
    const nativeMore = event.target.closest("[data-native-more]");
    if (nativeMore) {
      event.preventDefault();
      loadNativeMore(nativeMore);
      return;
    }

    const retry = event.target.closest("button[data-retry-classic]");
    if (retry) {
      event.preventDefault();
      retryClassic(retry.dataset.retryClassic);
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

      if (anchor.matches("[data-native-more]")) {
        event.preventDefault();
        event.stopImmediatePropagation();
        loadNativeMore(anchor);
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
  cancelNativeLoad();
  activeNavigation?.controller.abort();
  globalThis.location.assign(url);
}

function setNativeControlsPending(pending) {
  for (const control of classicRoot.querySelectorAll("[data-native-more]")) {
    if (pending) {
      control.setAttribute("aria-disabled", "true");
    } else {
      control.removeAttribute("aria-disabled");
    }
  }
}

function cancelNativeLoad() {
  if (!nativeLoad) {
    return;
  }
  nativeLoad.controller.abort();
  nativeLoad.link.textContent = nativeLoad.text;
  nativeLoad.container.classList.remove("orc-more-loading");
  nativeLoad = null;
  setNativeControlsPending(false);
}

function reconcileNativeContent(route, data, pageUrl) {
  const previousContent = classicRoot.querySelector("main.orc-content");
  const nextContent = route.kind === "comments"
    ? buildCommentsPage(route, data)
    : buildListingPage(route, data, pageUrl);
  const selector = "[data-fullname], [data-native-loader]";
  const key = (node) => node.dataset.fullname || node.dataset.nativeLoader;
  const existing = new Map(
    [...previousContent.querySelectorAll(selector)].map(
      (node) => [key(node), node]
    )
  );
  for (const fresh of [...nextContent.querySelectorAll(selector)].reverse()) {
    const previous = existing.get(key(fresh));
    if (!previous) {
      continue;
    }
    if (fresh.classList.contains("orc-comment")) {
      const oldEntry = previous.querySelector(":scope > .orc-comment-entry");
      const oldReplies = oldEntry.querySelector(":scope > .orc-child");
      const newReplies = fresh.querySelector(":scope > .orc-comment-entry > .orc-child");
      if (oldReplies && newReplies) {
        oldReplies.replaceChildren(...newReplies.childNodes);
      } else if (newReplies) {
        newReplies.hidden = previous.classList.contains("orc-comment-collapsed");
        oldEntry.append(newReplies);
      } else {
        oldReplies?.remove();
      }
    }
    fresh.replaceWith(previous);
  }
  previousContent.replaceWith(nextContent);
}

async function loadNativeMore(link) {
  if (nativeLoad || activeNavigation || link.getAttribute("aria-disabled") === "true") {
    return false;
  }
  if (!currentPage || currentPage.result.source !== "page" || !classicRoot.contains(link)) {
    console.error("Reddit Classic cannot use a loader from an inactive page.");
    return false;
  }
  const page = currentPage;
  const container = link.closest("[data-more-container]") || link.parentElement;
  link.dataset.nativeLabel ||= link.textContent;
  const load = {
    controller: new AbortController(),
    link, container, text: link.dataset.nativeLabel
  };
  nativeLoad = load;
  setNativeControlsPending(true);
  setNavigationPending(true);
  container.classList.remove("orc-more-error");
  container.classList.add("orc-more-loading");
  link.textContent = "loading more...";

  try {
    const updated = await fetchNativeFragment(
      page.result, page.route, link.dataset.nativeMore, load.controller.signal
    );
    if (nativeLoad !== load || currentPage !== page) {
      return false;
    }
    reconcileNativeContent(page.route, updated.data, page.url);
    Object.assign(page.result, updated, { nativeError: null });
    return true;
  } catch (error) {
    if (error.name === "AbortError" || load.controller.signal.aborted ||
        nativeLoad !== load || currentPage !== page) {
      return false;
    }
    console.error("Reddit Classic could not load the page's additional content.", error);
    container.classList.remove("orc-more-loading");
    container.classList.add("orc-more-error");
    link.textContent = `${load.text} - retry`;
    link.title = error.message;
    return false;
  } finally {
    if (nativeLoad === load) {
      nativeLoad = null;
      setNativeControlsPending(false);
      setNavigationPending(false);
    }
  }
}

async function loadMoreComments(link) {
  if (link.hasAttribute("data-native-more")) {
    return loadNativeMore(link);
  }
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

function renderFatalError(root, route, error, destination) {
  root.replaceChildren(
    buildHeader(route),
    buildSidebar(route, null, null),
    element(
      "main",
      { class: "orc-content orc-fatal", role: "alert" },
      element("h1", null, `Reddit Classic v${EXTENSION_VERSION} could not load this page`),
      element("p", null, error?.message || "An unknown error occurred."),
      buildRetryButton(destination)
    ),
    buildFooter()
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
    element(
      "p",
      null,
      `Reddit Classic v${EXTENSION_VERSION} changes presentation only. Content remains provided by Reddit.`
    )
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

function revealUnsupportedReddit() {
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
