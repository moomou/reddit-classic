"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { parseHTML, DOMParser } = require("linkedom");
const core = require("../extension/core.js");
const manifest = require("../extension/manifest.json");
const coreSource = fs.readFileSync(require.resolve("../extension/core.js"), "utf8");
const contentSource = fs.readFileSync(require.resolve("../extension/content.js"), "utf8");
const pageUrl = "https://www.reddit.com/r/soccer/";
const hotUrl = `${pageUrl}hot/`;
const route = core.parseRedditRoute(pageUrl);

function post(id = "abc123", attributes = "", body = "") {
  return `<shreddit-post id="t3_${id}" post-title="A match report"
    permalink="/r/soccer/comments/${id}/a_match_report/"
    author="match_reporter" created-timestamp="2026-10-20T12:30:00.000000+0000"
    score="1250" comment-count="42" post-type="text" domain="self.soccer"
    ${attributes}>${body}</shreddit-post>`;
}

function feedPosts(count, offset = 0) {
  return Array.from({ length: count }, (_, index) =>
    post(`feed${(offset + index).toString(36)}`)
  ).join("");
}

function feed(html) {
  return `<shreddit-feed>${html}</shreddit-feed>`;
}

function documentFor(html) {
  return parseHTML(`<!doctype html><html><head></head><body>${html}</body></html>`).document;
}

function htmlResponse(html, status = 200) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => "text/vnd.reddit.partial+html" },
    text: async () => html
  };
}

function nativeComment(id, parent, children = "") {
  return `<shreddit-comment thingid="t1_${id}" postid="t3_abc123"
    parentid="${parent}" author="commenter" score="5" created="2026-10-20T13:00:00Z">
    <div slot="comment"><p>${id}</p></div>${children}
  </shreddit-comment>`;
}

function contentContext(html, fetch, url = hotUrl, { loading = false } = {}) {
  const document = documentFor(html);
  Object.defineProperty(document, "readyState", {
    configurable: true, value: loading ? "loading" : "complete"
  });
  const window = document.defaultView;
  const location = new URL(url);
  location.assign = () => { throw new Error("Unexpected native navigation"); };
  location.reload = () => { throw new Error("Unexpected native reload"); };
  const context = vm.createContext({
    document,
    Node: window.Node,
    Element: window.Element,
    MutationObserver: window.MutationObserver,
    DOMParser,
    AbortController,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    location,
    fetch,
    browser: { runtime: { getManifest: () => manifest } },
    addEventListener() {},
    scrollTo() {},
    sessionStorage: {
      getItem() { return url; },
      removeItem() {}
    },
    console: { error() {}, warn() {} }
  });
  context.history = {
    state: null,
    replaceState(state, title, url) {
      this.state = state;
      location.href = new URL(url, location.href).href;
    },
    pushState(state, title, url) {
      this.replaceState(state, title, url);
    }
  };
  vm.runInContext(coreSource, context);
  // Pause document_start until a startup test dispatches DOMContentLoaded.
  if (!loading) {
    Object.defineProperty(document, "body", { configurable: true, value: null });
  }
  context.startup = vm.runInContext(contentSource, context);
  delete document.body;
  return context;
}

async function startClassic(context) {
  Object.defineProperty(context.document, "readyState", {
    configurable: true, value: "complete"
  });
  context.document.dispatchEvent(new context.document.defaultView.Event("DOMContentLoaded"));
  await context.startup;
}

function mountClassic(context) {
  vm.runInContext(`
    classicRoot = element("div", { id: "reddit-classic-root" });
    document.body.append(classicRoot);
    installInteractions(classicRoot);
    activateClassicView();
  `, context);
}

test("reads native post data without duplicates, ads, nested crossposts, or unrelated posts", () => {
  const document = documentFor(`<shreddit-feed>
    ${post("abc123", 'is-stickied is-nsfw="false"', `
      <div slot="text-body"><p>A &amp; B</p></div>
      ${post("nested")}
    `)}
    ${post("abc123")}
    ${post("ad123", "is-promoted")}
    ${post("other").replaceAll("/r/soccer/", "/r/football/")}
  </shreddit-feed>
  <a rel="next" href="/r/soccer/?after=t3_next123">next</a>`);
  const result = core.readPageData(document, route);
  assert.equal(result.data.children.length, 1);
  const data = result.data.children[0].data;
  assert.equal(data.id, "abc123");
  assert.equal(data.title, "A match report");
  assert.equal(data.score, 1250);
  assert.equal(data.num_comments, 42);
  assert.equal(data.created_utc, Date.parse("2026-10-20T12:30:00Z") / 1000);
  assert.equal(data.selftext_html, "<p>A &amp; B</p>");
  assert.equal(data.stickied, true);
  assert.equal(data.over_18, false);
  assert.equal(result.data.after, "t3_next123");
  assert.equal(result.data.dist, 1);
});

test("Hot uses explicit Hot page content rather than a default feed or unrelated cards", async () => {
  const requests = [];
  const ranked = (id, score, date) => post(id)
    .replace('post-title="A match report"', `post-title="${id}"`)
    .replace('score="1250"', `score="${score}"`)
    .replace('2026-10-20T12:30:00.000000+0000', date);
  const context = contentContext(`<shreddit-feed>${ranked("default1", 9000, "2026-10-20T15:00:00Z")}
    </shreddit-feed>`, async (url, options) => {
    requests.push({ url, options });
    assert.equal(url, hotUrl);
    return htmlResponse(`<shreddit-feed>
      ${ranked("hot1", 10, "2026-10-19T12:00:00Z")}
      ${ranked("hot2", 10000, "2026-10-20T16:00:00Z")}
      ${ranked("hot3", 500, "2026-10-20T10:00:00Z")}
    </shreddit-feed><section>${ranked("related1", 99999, "2026-10-20T18:00:00Z")}</section>`);
  }, pageUrl);
  await startClassic(context);
  assert.deepEqual([...context.document.querySelectorAll(".orc-thing")].map((node) => node.dataset.fullname),
    ["t3_hot1", "t3_hot2", "t3_hot3"]);
  assert.deepEqual([...context.document.querySelectorAll(".orc-title")].map((node) => node.textContent),
    ["hot1", "hot2", "hot3"]);
  assert.equal(context.location.href, hotUrl);
  assert.ok(context.document.querySelector('a[href="/r/soccer/hot/"]'));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].options.headers.Accept, "text/html");
  assert.equal(requests[0].options.credentials, "include");
});

test("query sorts request their own feed instead of labeling the default page Hot", async () => {
  const requests = [];
  const context = contentContext(`<shreddit-feed>${post("default1")}</shreddit-feed>`,
    async (url) => {
      requests.push(url);
      return htmlResponse(`<shreddit-feed>${post("new1")}${post("new2")}</shreddit-feed>`);
    }, `${pageUrl}?sort=new`);
  await startClassic(context);
  assert.deepEqual(requests, [`${pageUrl}new/`]);
  assert.deepEqual([...context.document.querySelectorAll(".orc-thing")].map((node) => node.dataset.fullname),
    ["t3_new1", "t3_new2"]);
  assert.equal(context.location.href, `${pageUrl}new/`);
});

test("ranked listings include all streamed feed chunks but not unowned same-community cards", () => {
  const document = core.preparePageDocument(documentFor(`
    <shreddit-feed>${post("hot1")}${post("hot2")}</shreddit-feed>
    <section>${post("related1")}</section>
    <template><shreddit-feed>${post("hot3")}</shreddit-feed></template>
    <template>${post("prefetch1")}</template>
  `));
  assert.deepEqual(core.readPageData(document, route, hotUrl).data.children.map((thing) => thing.data.id),
    ["hot1", "hot2", "hot3"]);
});

test("feed loaders require the requested feed family, sort, community and time window", () => {
  const partial = (src) => `<faceplate-partial src="${src}"></faceplate-partial>`;
  const base = "/svc/shreddit/community-more-posts/";
  const document = documentFor([
    `${base}hot/?name=soccer`,
    `${base}new/?name=soccer`,
    `${base}top/?name=soccer`,
    `${base}hot/?name=football`,
    `${base}hot/`,
    `${base}hot/?name=soccer&sort=new`,
    "/svc/shreddit/profiles/profile_posts-more-posts/hot/?name=soccer",
    "/svc/shreddit/feeds/home-feed?sort=HOT",
    "/svc/shreddit/feeds/popular-feed?sort=HOT"
  ].map(partial).join(""));
  assert.deepEqual(core.readPageLoaders(document, route, hotUrl).map((loader) => loader.url),
    [`${core.REDDIT_ORIGIN}${base}hot/?name=soccer`]);

  const topUrl = `${pageUrl}top/?t=week`;
  const topDocument = documentFor([
    `${base}top/?name=soccer&t=WEEK`,
    `${base}top/?name=soccer&t=day`,
    `${base}top/?name=soccer`,
    `${base}new/?name=soccer&t=week`
  ].map(partial).join(""));
  assert.deepEqual(core.readPageLoaders(topDocument, core.parseRedditRoute(topUrl), topUrl)
    .map((loader) => loader.url), [`${core.REDDIT_ORIGIN}${base}top/?name=soccer&t=WEEK`]);

  const popularUrl = "https://www.reddit.com/r/popular/top/?t=month";
  const popularDocument = documentFor([
    "/svc/shreddit/feeds/popular-feed?sort=TOP&t=MONTH",
    "/svc/shreddit/feeds/popular-feed?sort=NEW&t=MONTH",
    "/svc/shreddit/feeds/popular-feed?sort=TOP&t=YEAR",
    "/svc/shreddit/feeds/popular-feed?t=MONTH",
    `${base}top/?name=popular&t=month`
  ].map(partial).join(""));
  assert.deepEqual(core.readPageLoaders(popularDocument, core.parseRedditRoute(popularUrl), popularUrl)
    .map((loader) => loader.url), [`${core.REDDIT_ORIGIN}/svc/shreddit/feeds/popular-feed?sort=TOP&t=MONTH`]);
});

test("native pagination keeps the requested time window", () => {
  const url = `${pageUrl}top/?t=week`;
  const document = documentFor(`<shreddit-feed>${post()}</shreddit-feed>
    <a rel="next" href="/r/soccer/top/?t=day&after=t3_wrong">wrong window</a>
    <a rel="next" href="/r/soccer/top/?t=week&after=t3_right">same window</a>`);
  const data = core.readPageData(document, core.parseRedditRoute(url), url).data;
  assert.equal(data.after, "t3_right");
  assert.equal(data.native_next, `${pageUrl}top/?t=week&after=t3_right`);
});

test("ordered Hot batches survive earlier placeholders, community updates and cache navigation", async () => {
  const more = `${core.REDDIT_ORIGIN}/svc/shreddit/community-more-posts/hot/?name=soccer&after=opaque`;
  const community = `${core.REDDIT_ORIGIN}/svc/shreddit/feeds/subreddit-right-rail?name=soccer`;
  const newUrl = `${pageUrl}new/`;
  const requests = [];
  const context = contentContext(`<shreddit-feed>
    <faceplate-partial src="${more}"></faceplate-partial>
    ${["hot1", "hot2", "hot3"].map((id) => post(id).replace('score="1250"', 'score="-10"')).join("")}
    </shreddit-feed><faceplate-partial src="${community}"></faceplate-partial>`, async (url) => {
    requests.push(url);
    if (url === more) {
      return htmlResponse(`${post("hot2")}${feedPosts(22).replaceAll('score="1250"', 'score="99999"')}`);
    }
    if (url === community) {
      return htmlResponse(`<shreddit-subreddit-header name="soccer" description="Football"></shreddit-subreddit-header>
        <shreddit-feed>${post("injected1")}</shreddit-feed>`);
    }
    assert.equal(url, newUrl);
    return htmlResponse(`<shreddit-feed>${post("new1")}</shreddit-feed>`);
  }, hotUrl);
  await startClassic(context);
  const expected = ["t3_hot1", "t3_hot2", "t3_hot3",
    ...Array.from({ length: 22 }, (_, index) => `t3_feed${index.toString(36)}`)];
  const names = () => [...context.document.querySelectorAll(".orc-thing")].map((node) => node.dataset.fullname);
  assert.deepEqual(names(), expected);
  assert.equal(context.document.querySelector("#thing_t3_feedl .orc-rank").textContent, "25");
  assert.equal(await context.navigateClassic(newUrl), true);
  assert.deepEqual(names(), ["t3_new1"]);
  assert.equal(await context.navigateClassic(pageUrl, { historyMode: "none" }), true);
  assert.deepEqual(names(), expected);
  assert.deepEqual(requests, [more, community, newUrl]);
});

test("a redirect to a default or differently sorted page is not accepted as requested Hot data", async () => {
  for (const redirected of [pageUrl, `${pageUrl}new/`, "https://example.com/r/soccer/hot/"]) {
    const context = contentContext(`<shreddit-feed>${post("new1")}</shreddit-feed>`, async (url) => {
      assert.equal(url, hotUrl);
      return { ...htmlResponse(`<shreddit-feed>${post("wrong1")}</shreddit-feed>`), url: redirected };
    }, `${pageUrl}new/`);
    await assert.rejects(context.fetchPageData(core.buildApiUrl(route), null, route, hotUrl), /redirected/);
  }
});

test("keeps absent, abbreviated, or invalid native metadata unknown rather than inventing zeroes", () => {
  const document = documentFor(feed(post()
    .replace('score="1250"', 'score="1.2k"')
    .replace('comment-count="42"', "")
    .replace('created-timestamp="2026-10-20T12:30:00.000000+0000"', 'created-timestamp="invalid"')));
  const data = core.readPageData(document, route).data.children[0].data;
  assert.equal(data.score, null);
  assert.equal(data.num_comments, null);
  assert.equal(data.created_utc, null);
  assert.equal(core.readPageData(document, route).data.after, null);
});

test("reads comment timestamps and flat depth-based replies without borrowing a child's body", () => {
  const commentsRoute = core.parseRedditRoute(`${pageUrl}comments/abc123/a_match_report/`);
  const comment = (id, depth, body, replies = "") => `<shreddit-comment
    thingid="t1_${id}" postid="t3_abc123" depth="${depth}" author="commenter"
    created="2026-10-20T13:00:00.000000+0000" score="-3">
    ${body ? `<div slot="comment"><p>${body}</p></div>` : ""}
    ${replies}
  </shreddit-comment>`;
  const document = documentFor(`${post()}
    <shreddit-comment-tree post-id="t3_abc123">
      ${comment("parent", 0, "Parent")}
      ${comment("child", 1, "Child")}
      ${comment("sibling", 1, "Sibling")}
      ${comment("child", 1, "Duplicate")}
      ${comment("empty", 0, "", comment("nested", 1, "Nested"))}
    </shreddit-comment-tree>
    <shreddit-feed>${post("recommended")}</shreddit-feed>`);
  const result = core.readPageData(document, commentsRoute);
  assert.equal(result[0].data.children[0].data.id, "abc123");
  const comments = result[1].data.children;
  assert.deepEqual(comments.map((thing) => thing.data.id), ["parent", "empty"]);
  assert.deepEqual(
    comments[0].data.replies.data.children.map((thing) => thing.data.id),
    ["child", "sibling"]
  );
  assert.equal(comments[0].data.score, -3);
  assert.equal(comments[0].data.created_utc, Date.parse("2026-10-20T13:00:00Z") / 1000);
  assert.equal(comments[1].data.body_html, "");
  assert.equal(comments[1].data.replies.data.children[0].data.body_html, "<p>Nested</p>");
});

test("reads native search cards once and accepts only explicit empty search results", () => {
  const searchRoute = core.parseRedditRoute(`${pageUrl}search?q=match`);
  const document = documentFor(`<search-telemetry-tracker view-events="search/view/post">
    <search-telemetry-tracker click-events="search/click/post">
      <a data-testid="post-title" href="/r/soccer/comments/abc123/report/">A match report</a>
    </search-telemetry-tracker>
    <a data-testid="post-title-text" href="/r/soccer/comments/abc123/report/">A match report</a>
    <faceplate-timeago ts="2026-10-20T12:30:00.000000+0000"></faceplate-timeago>
    <div data-testid="search-counter-row">
      <faceplate-number number="7"></faceplate-number>
      <faceplate-number number="12"></faceplate-number>
    </div>
  </search-telemetry-tracker>
  <shreddit-feed>${post("recommended")}</shreddit-feed>`);
  const result = core.readPageData(document, searchRoute);
  assert.equal(result.data.children.length, 1);
  assert.equal(result.data.children[0].data.score, 7);
  assert.equal(result.data.children[0].data.num_comments, 12);
  assert.equal(core.readPageData(documentFor("<shreddit-app></shreddit-app>"), searchRoute), null);
  assert.equal(core.readPageData(documentFor(
    '<search-telemetry-tracker view-events="search/view/no_results"></search-telemetry-tracker>'
  ), searchRoute).data.children.length, 0);
});

test("does not mistake security gates or unrelated pagination for usable page data", () => {
  assert.equal(core.readPageData(documentFor(
    `<shreddit-interstitial></shreddit-interstitial>${post()}`
  ), route), null);
  assert.equal(core.readPageData(documentFor("<title>Reddit</title><form>Security check</form>"), route), null);
  for (const href of [
    "https://example.com/?after=t3_next",
    "/r/football/?after=t3_next",
    "/r/soccer/?after=not-a-post"
  ]) {
    const result = core.readPageData(documentFor(
      `${feed(post())}<a rel="next" href="${href}">next</a>`
    ), route);
    assert.equal(result.data.after, null);
  }
});

test("readable page content renders without any JSON requests or degraded-mode warning", async () => {
  const requests = [];
  const context = contentContext(feed(post()
    .replace('score="1250"', "")
    .replace('comment-count="42"', "")
    .replace('created-timestamp="2026-10-20T12:30:00.000000+0000"', "")), async (url, options) => {
    requests.push({ url, options });
    return { status: 403, ok: false };
  });
  mountClassic(context);
  const result = await context.navigateClassic(pageUrl, {
    initial: true,
    historyMode: "none"
  });
  assert.equal(result, true);
  assert.equal(context.document.querySelector(".orc-title").textContent, "A match report");
  assert.equal(context.document.querySelector(".orc-score").textContent, "?");
  assert.equal(context.document.querySelector(".orc-comments-link").textContent, "comments");
  assert.match(context.document.querySelector(".orc-tagline").textContent, /time unavailable/);
  assert.equal(context.document.querySelector('[role="status"]'), null);
  assert.equal(context.document.querySelector(".orc-sidebar-error"), null);
  assert.equal(requests.length, 0);
});

test("startup ignores the legacy modern-UI bypass and renders page data in classic", async () => {
  const context = contentContext(feed(post()), async () => ({ status: 403, ok: false }));
  await startClassic(context);
  const root = context.document.querySelector("#reddit-classic-root");
  assert.ok(root);
  assert.equal(root.querySelector(".orc-title").textContent, "A match report");
  assert.equal(root.querySelector("[data-show-current]"), null);
  assert.equal(root.getAttribute("aria-busy"), "false");
  assert.equal(context.document.documentElement.classList.contains("reddit-classic-active"), true);
  assert.equal(context.document.documentElement.classList.contains("reddit-classic-passthrough"), false);
});

test("the original core/content script pair renders HTML without a separate parser global", async () => {
  const context = contentContext(feed(post()), async () => ({ status: 403, ok: false }));
  delete context.RedditClassicPageData;
  await startClassic(context);
  assert.equal(context.RedditClassicPageData, undefined);
  const root = context.document.querySelector("#reddit-classic-root");
  assert.equal(
    root.querySelector(".orc-title")?.textContent,
    "A match report",
    root.querySelector(".orc-fatal")?.textContent
  );
  assert.equal(root.querySelector(".orc-fatal"), null);
  assert.ok(root.querySelector(".orc-footer").textContent.includes(`Reddit Classic v${manifest.version}`));
});

test("an older content script can read native posts through the bundled core", () => {
  const context = vm.createContext({
    document: documentFor(feed(post())),
    URL
  });
  vm.runInContext(coreSource, context);
  const result = vm.runInContext(`
    globalThis.RedditClassicPageData.readPageData(
      document,
      globalThis.RedditClassicCore.parseRedditRoute(${JSON.stringify(pageUrl)})
    )
  `, context);
  assert.equal(result.data.children.length, 1);
  assert.equal(result.data.children[0].data.title, "A match report");
  assert.equal(result.data.children[0].data.score, 1250);
});

test("blocked startup keeps the complete classic shell and retry recovers without native navigation", async () => {
  let blocked = true;
  const context = contentContext('<main id="modern-page">Security check</main>', async (url) => blocked
    ? { status: 403, ok: false }
    : htmlResponse(feed(post())));
  await startClassic(context);
  const root = context.document.querySelector("#reddit-classic-root");
  assert.ok(root.querySelector(".orc-header"));
  assert.ok(root.querySelector(".orc-side"));
  assert.ok(root.querySelector(".orc-footer"));
  assert.equal(
    root.querySelector(".orc-fatal h1").textContent,
    `Reddit Classic v${manifest.version} could not load this page`
  );
  assert.match(root.querySelector(".orc-fatal").textContent, /HTTP 403/);
  assert.equal(root.querySelector("[data-show-current]"), null);
  assert.equal(context.document.documentElement.classList.contains("reddit-classic-active"), true);
  assert.equal(context.document.documentElement.classList.contains("reddit-classic-passthrough"), false);

  blocked = false;
  root.querySelector("[data-retry-classic]").dispatchEvent(
    new context.document.defaultView.Event("click", { bubbles: true })
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(context.document.querySelector("#reddit-classic-root"), root);
  assert.ok(root.querySelector("#siteTable"));
  assert.equal(root.querySelector(".orc-fatal"), null);
  assert.equal(root.getAttribute("aria-busy"), "false");
  assert.equal(context.document.documentElement.classList.contains("reddit-classic-active"), true);
  assert.equal(context.document.documentElement.classList.contains("reddit-classic-passthrough"), false);
});

test("retry fetches fresh HTML when JSON stays blocked instead of exposing the modern page", async () => {
  const requests = [];
  const context = contentContext('<main id="modern-page">Security check</main>', async (url, options) => {
    requests.push({ url, options });
    return url.includes(".json")
      ? { status: 403, ok: false }
      : { status: 200, ok: true, text: async () => `<html><body>${feed(post())}</body></html>` };
  });
  await startClassic(context);
  const root = context.document.querySelector("#reddit-classic-root");
  assert.ok(root.querySelector(".orc-fatal"));
  assert.equal(await context.retryClassic(pageUrl), true);
  assert.equal(root.querySelector(".orc-fatal"), null);
  assert.equal(root.querySelector(".orc-title").textContent, "A match report");
  const htmlRequests = requests.filter((request) => request.options.headers.Accept === "text/html");
  assert.equal(htmlRequests.length, 1);
  assert.equal(htmlRequests[0].url, hotUrl);
  assert.equal(htmlRequests[0].options.credentials, "include");
  assert.equal(context.document.documentElement.classList.contains("reddit-classic-active"), true);
  assert.equal(context.document.documentElement.classList.contains("reddit-classic-passthrough"), false);
});

test("retry discards cached data that previously failed to render", async () => {
  let valid = false;
  let pageRequests = 0;
  const context = contentContext("", async (url, options) => {
    if (options.headers.Accept === "text/html") {
      return htmlResponse("<main>Security check</main>");
    }
    if (url.includes("/about.json")) {
      return { status: 200, ok: true, json: async () => ({ data: null }) };
    }
    pageRequests += 1;
    return {
      status: 200,
      ok: true,
      json: async () => valid ? { kind: "Listing", data: { children: [] } } : {}
    };
  });
  await startClassic(context);
  const root = context.document.querySelector("#reddit-classic-root");
  assert.ok(root.querySelector(".orc-fatal"));
  valid = true;
  assert.equal(await context.retryClassic(pageUrl), true);
  assert.equal(pageRequests, 2);
  assert.equal(root.querySelector(".orc-fatal"), null);
  assert.ok(root.querySelector("#siteTable"));
});

test("failed navigation keeps classic content and retries the failed destination in-place", async () => {
  let recovered = false;
  const nextUrl = `${pageUrl}new/`;
  const context = contentContext(feed(post()), async (url) => recovered
    ? htmlResponse(feed(post("next123")))
    : url.includes(".json")
      ? { status: 403, ok: false }
      : { status: 200, ok: true, text: async () => "<html><body>Security check</body></html>" });
  await startClassic(context);
  const root = context.document.querySelector("#reddit-classic-root");
  assert.equal(await context.navigateClassic(nextUrl), false);
  assert.equal(context.location.href, hotUrl);
  assert.equal(root.querySelector(".orc-title").textContent, "A match report");
  assert.equal(root.querySelector(".orc-navigation-error [data-retry-classic]").dataset.retryClassic, nextUrl);
  assert.equal(root.querySelector("[data-show-current]"), null);
  assert.equal(context.document.documentElement.classList.contains("reddit-classic-active"), true);

  recovered = true;
  root.querySelector(".orc-navigation-error [data-retry-classic]").dispatchEvent(
    new context.document.defaultView.Event("click", { bubbles: true })
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(context.location.href, nextUrl);
  assert.equal(context.document.querySelector("#reddit-classic-root"), root);
  assert.equal(root.querySelector(".orc-navigation-error"), null);
  assert.equal(root.querySelector(".orc-fatal"), null);
  assert.ok(root.querySelector("#siteTable"));
  assert.equal(context.document.documentElement.classList.contains("reddit-classic-active"), true);
  assert.equal(context.document.documentElement.classList.contains("reddit-classic-passthrough"), false);
});

test("unsupported routes remain outside the extension's classic-page scope", async () => {
  const context = contentContext("<main>Wiki</main>", async () => {
    throw new Error("Unsupported routes must not request page data");
  }, `${pageUrl}wiki/rules/`);
  await startClassic(context);
  assert.equal(context.document.querySelector("#reddit-classic-root"), null);
  assert.equal(context.document.documentElement.classList.contains("reddit-classic-passthrough"), true);
});

test("available JSON still renders full metadata without the fallback warning", async () => {
  const payload = {
    kind: "Listing",
    data: {
      children: [{
        kind: "t3",
        data: {
          id: "abc123",
          name: "t3_abc123",
          title: "JSON match report",
          author: "reporter",
          permalink: "/r/soccer/comments/abc123/report/",
          url: "https://example.com/report",
          score: 250,
          num_comments: 17,
          created_utc: 1_792_499_400
        }
      }],
      dist: 1,
      after: "t3_abc123"
    }
  };
  const context = contentContext("", async (url) => ({
    status: 200,
    ok: true,
    json: async () => url.includes("/about.json")
      ? { data: { title: "Soccer", subscribers: 1234, created_utc: 1_000_000_000 } }
      : payload
  }));
  mountClassic(context);
  assert.equal(await context.navigateClassic(pageUrl, { historyMode: "none" }), true);
  assert.equal(context.document.querySelector(".orc-title").textContent, "JSON match report");
  assert.equal(context.document.querySelector(".orc-score").textContent, "250");
  assert.equal(context.document.querySelector(".orc-comments-link").textContent, "17 comments");
  assert.equal(context.document.querySelector(".orc-subscribers strong").textContent, "1,234");
  assert.ok(context.document.querySelector('a[rel="next"]'));
  assert.equal(context.document.querySelector('[role="status"]'), null);
});

test("successful JSON and non-403 failures keep their original behavior", async () => {
  const payload = { kind: "Listing", data: { children: [] } };
  const context = contentContext("", async () => ({
    status: 200,
    ok: true,
    json: async () => payload
  }));
  const result = await context.fetchPageData(core.buildApiUrl(route), null, route, pageUrl);
  assert.equal(result.data, payload);
  assert.equal(result.source, "json");

  for (const status of [401, 404, 429, 500]) {
    let requests = 0;
    const failing = contentContext("", async () => {
      requests += 1;
      return { status, ok: false };
    });
    await assert.rejects(
      failing.fetchPageData(core.buildApiUrl(route), null, route, pageUrl),
      new RegExp(`HTTP ${status}`)
    );
    assert.equal(requests, 1);
  }
});

test("page-backed navigation fetches HTML and never reuses an unrelated initial document", async () => {
  const requests = [];
  const nextUrl = `${pageUrl}new/?after=t3_abc123&t=week`;
  const nextRoute = core.parseRedditRoute(nextUrl);
  const controller = new AbortController();
  const context = contentContext(feed(post()), async (url, options) => {
    requests.push({ url, options });
    return htmlResponse(feed(post("next123")));
  });
  await context.fetchPageData(core.buildApiUrl(route), controller.signal, route, pageUrl);
  assert.equal(requests.length, 0);
  const result = await context.fetchPageData(
    core.buildApiUrl(nextRoute), controller.signal, nextRoute, nextUrl
  );
  assert.equal(result.data.data.children[0].data.id, "next123");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, nextUrl);
  assert.equal(requests[0].options.headers.Accept, "text/html");
  assert.equal(requests[0].options.credentials, "include");
  assert.equal(requests[0].options.signal, controller.signal);

  context.location.href = nextUrl;
  const revisited = await context.fetchPageData(
    core.buildApiUrl(nextRoute), controller.signal, nextRoute, nextUrl
  );
  assert.equal(revisited.data.data.children[0].data.id, "next123");
  assert.equal(requests.length, 2);
  const original = await context.fetchPageData(
    core.buildApiUrl(route), controller.signal, route, pageUrl
  );
  assert.equal(original.data.data.children[0].data.id, "abc123");
  assert.equal(requests.length, 2);
});

test("HTTP 200 challenge HTML is an error, not an empty successful listing", async () => {
  const context = contentContext("", async () => ({ status: 403, ok: false }));
  await assert.rejects(
    context.fetchPageData(core.buildApiUrl(route), null, route, pageUrl),
    /no readable content.*security check/
  );

  const navigating = contentContext(feed(post()), async (url) => url.includes(".json")
    ? { status: 403, ok: false }
    : { status: 200, ok: true, text: async () => "<html><body><form>Security check</form></body></html>" });
  await navigating.fetchPageData(core.buildApiUrl(route), null, route, pageUrl);
  const nextUrl = `${pageUrl}new/`;
  const nextRoute = core.parseRedditRoute(nextUrl);
  await assert.rejects(
    navigating.fetchPageData(core.buildApiUrl(nextRoute), null, nextRoute, nextUrl),
    /no readable content/
  );
});

test("native hydration can complete or be cancelled without caching stale data", async () => {
  const context = contentContext("<shreddit-app></shreddit-app>", async () => ({
    status: 403,
    ok: false
  }));
  const loading = context.fetchPageData(core.buildApiUrl(route), null, route, pageUrl);
  await new Promise((resolve) => setImmediate(resolve));
  context.document.querySelector("shreddit-app").innerHTML = feed(post());
  assert.equal((await loading).data.data.children[0].data.id, "abc123");

  const controller = new AbortController();
  const cancelled = contentContext("<shreddit-app></shreddit-app>", async () => ({
    status: 403,
    ok: false
  }));
  const pending = cancelled.getPageData(
    core.buildApiUrl(route), controller.signal, route, pageUrl
  );
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  cancelled.document.querySelector("shreddit-app").innerHTML = feed(post("fresh123"));
  const fresh = await cancelled.getPageData(core.buildApiUrl(route), null, route, pageUrl);
  assert.equal(fresh.data.data.children[0].data.id, "fresh123");
});

test("native hydration times out with an actionable error instead of an empty listing", async () => {
  const context = contentContext("<shreddit-app></shreddit-app>", async () => ({
    status: 403,
    ok: false
  }));
  let expire;
  let cleared = false;
  context.setTimeout = (callback) => {
    expire = callback;
    return 1;
  };
  context.clearTimeout = () => { cleared = true; };
  const pending = context.fetchPageData(core.buildApiUrl(route), null, route, pageUrl);
  await new Promise((resolve) => setImmediate(resolve));
  expire();
  await assert.rejects(pending, /no readable content.*security check/);
  assert.equal(cleared, true);
});

test("page-backed startup reads streamed templates, native media, and correctly labeled community statistics", async () => {
  const gallery = post("gallery", 'post-flair-text="Highlights"', `
    <div slot="post-media-container">
      <img src="https://i.redd.it/one.jpg"><img src="https://i.redd.it/two.jpg">
      <img src="https://i.redd.it/one.jpg">
    </div>
  `).replace('post-type="text"', 'post-type="gallery"');
  const video = post("video", "", `<shreddit-player-2 packaged-media-json='${JSON.stringify({
    playbackMp4s: { permutations: [
      { source: { url: "javascript:bad" } },
      { source: { url: "https://packaged-media.redd.it/clip.mp4" } }
    ] }
  })}'></shreddit-player-2>`).replace('post-type="text"', 'post-type="video"');
  const context = contentContext(`
    <template><template><shreddit-feed>${gallery}${video}</shreddit-feed></template></template>
    <shreddit-subreddit-header name="soccer" description="Football discussion"
      weekly-active-users="0" weekly-contributions="2458" subscribers="-1">
    </shreddit-subreddit-header>
  `, async () => { throw new Error("A readable page must not request JSON"); });
  await startClassic(context);
  assert.equal(context.document.querySelectorAll(".orc-thing").length, 2);
  assert.equal(context.document.querySelectorAll(".orc-gallery img").length, 2);
  assert.equal(context.document.querySelector("video").getAttribute("src"), "https://packaged-media.redd.it/clip.mp4");
  assert.equal(context.document.querySelector(".orc-link-flair").textContent, "Highlights");
  assert.equal(context.document.querySelector(".orc-weekly-active").textContent, "0 weekly active users");
  assert.equal(context.document.querySelector(".orc-weekly-contributions").textContent, "2,458 weekly contributions");
  assert.equal(context.document.querySelector(".orc-public-description").textContent, "Football discussion");
  assert.equal(context.document.querySelector(".orc-subscribers"), null);
  assert.equal(context.document.querySelector(".orc-active-count"), null);
  assert.equal(context.document.querySelector(".orc-community-age"), null);
  assert.equal(context.document.querySelector('[role="status"]'), null);
});

test("document-start waits for the complete native feed even when the body already exists", async () => {
  let requests = 0;
  const context = contentContext(`<shreddit-feed>${post()}</shreddit-feed>`, async () => {
    requests += 1;
    throw new Error("The loading native document must not trigger a JSON request");
  }, hotUrl, { loading: true });
  await new Promise((resolve) => setImmediate(resolve));
  const root = context.document.querySelector("#reddit-classic-root");
  assert.equal(root.getAttribute("aria-busy"), "true");
  context.document.querySelector("shreddit-feed").insertAdjacentHTML("beforeend", post("late123"));
  await startClassic(context);
  assert.equal(root.querySelectorAll(".orc-thing").length, 2);
  assert.ok(root.querySelector("#thing_t3_late123"));
  assert.equal(requests, 0);

  const aborted = contentContext(feed(post()), async () => htmlResponse(feed(post("next123"))),
    hotUrl, { loading: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await aborted.navigateClassic(`${pageUrl}new/`), true);
  await aborted.startup;
  await startClassic(aborted);
  assert.ok(aborted.document.querySelector("#thing_t3_next123"));
  assert.equal(aborted.document.querySelector("#reddit-classic-root #thing_t3_abc123"), null);
});

test("a lazy initial feed loads its actual HTML partial, and only HTTP 204 proves an empty feed", async () => {
  const src = "https://www.reddit.com/svc/shreddit/community-more-posts/hot/?name=soccer";
  const html = `<shreddit-feed><faceplate-partial src="${src}"></faceplate-partial></shreddit-feed>`;
  const requests = [];
  const context = contentContext(html, async (url) => {
    requests.push(url);
    return htmlResponse(`<template>${post()}</template>`);
  });
  await startClassic(context);
  assert.ok(context.document.querySelector("#thing_t3_abc123"));
  assert.deepEqual(requests, [src]);

  const empty = contentContext(html, async () => htmlResponse("", 204));
  await startClassic(empty);
  assert.equal(empty.document.querySelector(".orc-fatal"), null);
  assert.match(empty.document.querySelector("#siteTable").textContent, /no posts/);

  const challenge = contentContext(html, async () => htmlResponse("<form>Security check</form>"));
  await startClassic(challenge);
  assert.match(challenge.document.querySelector(".orc-fatal").textContent, /no additional readable content/);
});

test("all streamed feed chunks render, not just the three posts in the first feed element", async () => {
  const context = contentContext(`
    <shreddit-feed>${feedPosts(3)}</shreddit-feed>
    <template><shreddit-feed>${feedPosts(22, 3)}</shreddit-feed></template>
    <template>${post("feed0")}${post("ad123", "is-promoted")}</template>
    <aside>${post("sidebar")}
      <faceplate-partial src="/svc/shreddit/community-more-posts/hot/?name=soccer&after=sidebar"></faceplate-partial>
    </aside>
    <section role="complementary">${post("rail")}
      <faceplate-partial src="/svc/shreddit/community-more-posts/hot/?name=soccer&after=rail"></faceplate-partial>
    </section>
  `, async () => { throw new Error("The complete streamed page must not request JSON"); });
  await startClassic(context);
  const posts = [...context.document.querySelectorAll(".orc-thing")];
  assert.equal(posts.length, 25);
  assert.equal(new Set(posts.map((node) => node.dataset.fullname)).size, 25);
  assert.ok(context.document.querySelector("#thing_t3_feedo"));
  assert.equal(context.document.querySelector("#thing_t3_ad123"), null);
  assert.equal(context.document.querySelector("#thing_t3_sidebar"), null);
  assert.equal(context.document.querySelector("#thing_t3_rail"), null);
  assert.equal(context.document.querySelector("[data-native-more]"), null);
});

test("three-post initial batches follow real continuations until 25 unique posts or an explicit end", async () => {
  for (const subreddit of ["soccer", "popular", "all"]) {
    const url = `https://www.reddit.com/r/${subreddit}/hot/`;
    const endpoint = subreddit === "soccer"
      ? "https://www.reddit.com/svc/shreddit/community-more-posts/hot/?name=soccer"
      : "https://www.reddit.com/svc/shreddit/feeds/popular-feed?sort=HOT";
    const first = `${endpoint}&after=opaque-one`;
    const second = `${endpoint}&after=opaque-two`;
    const third = `${endpoint}&after=opaque-three`;
    const requests = [];
    const context = contentContext(`<shreddit-feed>${feedPosts(3)}</shreddit-feed>
      <faceplate-partial src="${first}"></faceplate-partial>`, async (src, options) => {
      requests.push({ src, options });
      assert.ok(requests.length <= 2, "A full page must stop automatic loading");
      assert.ok(src === first || src === second, "Only page-provided continuation URLs are allowed");
      return src === first
        ? htmlResponse(`<template>${feedPosts(12)}
            <faceplate-partial src="${second}"></faceplate-partial></template>`)
        : htmlResponse(`<template>${feedPosts(14, 11)}
            <faceplate-partial src="${third}"></faceplate-partial></template>`);
    }, url);
    await startClassic(context);
    const posts = [...context.document.querySelectorAll(".orc-thing")];
    assert.equal(posts.length, 25, subreddit);
    assert.equal(new Set(posts.map((node) => node.dataset.fullname)).size, 25, subreddit);
    assert.equal(context.document.querySelector("#thing_t3_feedo .orc-rank").textContent, "25");
    assert.deepEqual(requests.map((request) => request.src), [first, second]);
    assert.ok(requests.every((request) =>
      request.options.credentials === "include" &&
      request.options.headers.Accept.includes("text/vnd.reddit.partial+html")));
    assert.ok(context.document.querySelector("[data-native-more]"));
    assert.equal(context.document.querySelector('[role="alert"]'), null);
  }

  let requests = 0;
  const short = contentContext(`<shreddit-feed>${feedPosts(3)}
    <faceplate-partial src="/svc/shreddit/community-more-posts/hot/?name=soccer"></faceplate-partial>
  </shreddit-feed>`, async () => {
    requests += 1;
    return htmlResponse("", 204);
  });
  await startClassic(short);
  assert.equal(short.document.querySelectorAll(".orc-thing").length, 3);
  assert.equal(short.document.querySelector("[data-native-more]"), null);
  assert.equal(short.document.querySelector('[role="alert"]'), null);
  assert.equal(requests, 1);
});

test("a failed initial continuation keeps the three posts with an explicit retryable error", async () => {
  const src = "https://www.reddit.com/svc/shreddit/community-more-posts/hot/?name=soccer&after=opaque";
  let requests = 0;
  const context = contentContext(`<shreddit-feed>${feedPosts(3)}
    <faceplate-partial src="${src}"></faceplate-partial></shreddit-feed>`, async (url) => {
    assert.equal(url, src);
    requests += 1;
    return requests === 1 ? htmlResponse("", 403) : htmlResponse(feedPosts(25));
  });
  await startClassic(context);
  assert.equal(context.document.querySelectorAll(".orc-thing").length, 3);
  assert.match(context.document.querySelector('[role="alert"]')?.textContent || "", /^Only 3 posts loaded\..*HTTP 403/);
  assert.equal(context.document.querySelector(".orc-fatal"), null);
  assert.equal(await context.loadNativeMore(context.document.querySelector("[data-native-more]")), true);
  assert.equal(context.document.querySelectorAll(".orc-thing").length, 25);
  assert.equal(context.document.querySelector('[role="alert"]'), null);
  assert.equal(requests, 2);
});

test("navigation cancels initial feed completion without caching a half-loaded page", async () => {
  const first = "https://www.reddit.com/svc/shreddit/community-more-posts/hot/?name=soccer&after=one";
  const second = first.replace("after=one", "after=two");
  const nextUrl = `${pageUrl}new/`;
  const requests = [];
  let release;
  let pendingSignal;
  let secondRequests = 0;
  const context = contentContext(`<shreddit-feed>${feedPosts(3)}</shreddit-feed>
    <faceplate-partial src="${first}"></faceplate-partial>`, async (url, options) => {
    requests.push(url);
    if (url === first) {
      return htmlResponse(`${feedPosts(6)}<faceplate-partial src="${second}"></faceplate-partial>`);
    }
    if (url === second) {
      secondRequests += 1;
      if (secondRequests === 1) {
        pendingSignal = options.signal;
        return new Promise((resolve) => { release = resolve; });
      }
      return htmlResponse(feedPosts(25));
    }
    assert.equal(url, nextUrl);
    return htmlResponse(feed(`${post("next123")}${feedPosts(24, 100)}`));
  });
  const startup = startClassic(context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof release, "function");
  assert.equal(await context.navigateClassic(nextUrl), true);
  assert.equal(pendingSignal.aborted, true);
  release(htmlResponse(post("late123")));
  await startup;
  assert.ok(context.document.querySelector("#thing_t3_next123"));
  assert.equal(context.document.querySelector("#thing_t3_late123"), null);
  assert.equal(await context.navigateClassic(pageUrl, { historyMode: "none" }), true);
  assert.equal(context.document.querySelectorAll(".orc-thing").length, 25);
  assert.equal(context.document.querySelector("#thing_t3_late123"), null);
  assert.deepEqual(requests, [first, second, nextUrl, first, second]);
});

test("native pagination follows the actual HTML link and caches distinct opaque cursors separately", async () => {
  const nextUrl = `${hotUrl}?cursor=opaque-one&view=compact`;
  const lastUrl = `${hotUrl}?cursor=opaque-two&view=compact`;
  const requests = [];
  const context = contentContext(`${feed(post())}
    <a rel="nofollow next" href="#same-page">not pagination</a>
    <a rel="nofollow next" href="https://www.reddit.com:444/r/soccer/?cursor=wrong">not same origin</a>
    <a rel="nofollow next" href="?cursor=opaque-one&view=compact">next</a>`,
    async (url, options) => {
      requests.push({ url, options });
      return htmlResponse(`<template>${feed(post(url === nextUrl ? "next123" : "last123"))}
        ${url === nextUrl ? '<a rel="next" href="?cursor=opaque-two&view=compact">next</a>' : ""}
      </template>`);
    });
  await startClassic(context);
  assert.equal(context.document.querySelector('a[rel="next"]').getAttribute("href"), nextUrl);
  assert.equal(await context.navigateClassic(nextUrl), true);
  assert.ok(context.document.querySelector("#thing_t3_next123"));
  assert.equal(context.document.querySelector('a[rel="next"]').getAttribute("href"), lastUrl);
  assert.equal(await context.navigateClassic(lastUrl), true);
  assert.ok(context.document.querySelector("#thing_t3_last123"));
  assert.equal(await context.navigateClassic(nextUrl, { historyMode: "none" }), true);
  assert.ok(context.document.querySelector("#thing_t3_next123"));
  assert.deepEqual(requests.map((request) => request.url), [nextUrl, lastUrl]);
  assert.ok(requests.every((request) => request.options.headers.Accept === "text/html"));
});

test("native cursor pages do not manufacture JSON-style pagination links", async () => {
  const context = contentContext(feed(post()), async () => {
    throw new Error("The explicit native page is already readable");
  }, `${hotUrl}?after=opaque-page&view=compact`);
  await startClassic(context);
  assert.ok(context.document.querySelector("#thing_t3_abc123"));
  assert.ok(!context.document.querySelector('a[rel="prev"]'));
  assert.ok(!context.document.querySelector('a[rel="next"]'));
});

test("native search pagination loads page-provided result cards without JSON", async () => {
  const searchUrl = `${pageUrl}search?q=match`;
  const src = "https://www.reddit.com/svc/shreddit/search?query=match&cursor=opaque";
  const card = (id) => `<search-telemetry-tracker view-events="search/view/post">
    <a data-testid="post-title" href="/r/soccer/comments/${id}/report/">Match report ${id}</a>
    <div data-testid="search-counter-row"><faceplate-number number="7"></faceplate-number>
      <faceplate-number number="12"></faceplate-number></div>
  </search-telemetry-tracker>`;
  const requests = [];
  const context = contentContext(`${card("abc123")}
    ${Array.from({ length: 24 }, (_, index) => card(`search${index}`)).join("")}
    <faceplate-partial src="${src}"></faceplate-partial>`,
    async (url) => {
      requests.push(url);
      return htmlResponse(`<template>${card("next123")}</template>`);
    }, searchUrl);
  await startClassic(context);
  assert.equal(await context.loadNativeMore(context.document.querySelector("[data-native-more]")), true);
  assert.equal(context.document.querySelectorAll(".orc-thing").length, 26);
  assert.match(context.document.querySelector(".orc-search-summary").textContent, /26 results shown/);
  assert.equal(context.document.querySelector('.orc-search input[name="q"]').value, "match");
  assert.deepEqual(requests, [src]);
});

test("native feed loaders append unique posts without losing expanded previews or search input", async () => {
  const first = "https://www.reddit.com/svc/shreddit/community-more-posts/hot/?name=soccer&after=opaque-one";
  const second = first.replace("opaque-one", "opaque-two");
  const requests = [];
  const context = contentContext(`<shreddit-feed>
    ${post("abc123", "", '<div slot="text-body"><p>Match details</p></div>')}
    ${feedPosts(24)}
    <faceplate-partial src="${first}"></faceplate-partial>
  </shreddit-feed>`, async (url, options) => {
    requests.push({ url, options });
    return url === first
      ? htmlResponse(`<template>${post()}${post("next123")}
          <faceplate-partial src="${second}"></faceplate-partial></template>`)
      : htmlResponse("", 204);
  });
  await startClassic(context);
  const original = context.document.querySelector("#thing_t3_abc123");
  const search = context.document.querySelector('.orc-search input[name="q"]');
  search.value = "unfinished search";
  original.querySelector("[data-expando]").setAttribute("aria-expanded", "true");
  original.querySelector(".orc-expando").hidden = false;
  context.document.querySelector("[data-native-more]").dispatchEvent(
    new context.document.defaultView.Event("click", { bubbles: true })
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(context.document.querySelectorAll(".orc-thing").length, 26);
  assert.equal(context.document.querySelector("#thing_t3_abc123"), original);
  assert.equal(original.querySelector("[data-expando]").getAttribute("aria-expanded"), "true");
  assert.equal(context.document.querySelector('.orc-search input[name="q"]'), search);
  assert.equal(search.value, "unfinished search");
  assert.equal(context.document.querySelector("#thing_t3_next123 .orc-rank").textContent, "26");
  assert.equal(await context.loadNativeMore(context.document.querySelector("[data-native-more]")), true);
  assert.equal(context.document.querySelector("[data-native-more]"), null);
  assert.equal(context.document.querySelectorAll(".orc-thing").length, 26);
  assert.deepEqual(requests.map((request) => request.url), [first, second]);
  assert.ok(requests.every((request) =>
    request.options.credentials === "include" &&
    request.options.headers.Accept.includes("text/vnd.reddit.partial+html")));
});

test("native comment loaders hydrate the initial thread and preserve collapsed parents when replies arrive", async () => {
  const threadUrl = `${pageUrl}comments/abc123/a_match_report/`;
  const initial = "https://www.reddit.com/svc/shreddit/comment-tree/abc123?sort=confidence";
  const replies = "https://www.reddit.com/svc/shreddit/replies?opaque=children";
  const requests = [];
  let release;
  const context = contentContext(`${post()}<faceplate-partial src="${initial}"></faceplate-partial>`,
    async (url) => {
      requests.push(url);
      if (url === initial) {
        return htmlResponse(`<template><shreddit-comment-tree post-id="t3_abc123">
          ${nativeComment("parent", "t3_abc123", `<faceplate-partial src="${replies}"></faceplate-partial>`)}
        </shreddit-comment-tree></template>`);
      }
      return new Promise((resolve) => { release = resolve; });
    }, threadUrl);
  await startClassic(context);
  const parent = context.document.querySelector("#thing_t1_parent");
  const link = parent.querySelector("[data-native-more]");
  assert.equal(link.textContent, "load more comments");
  const loading = context.loadNativeMore(link);
  assert.equal(await context.loadNativeMore(link), false);
  parent.querySelector("[data-collapse-comment]").dispatchEvent(
    new context.document.defaultView.Event("click", { bubbles: true })
  );
  release(htmlResponse(`<template>
    ${nativeComment("parent", "t3_abc123")}
    ${nativeComment("child", "t1_parent")}
    ${nativeComment("foreign", "t3_other").replace('postid="t3_abc123"', 'postid="t3_other"')}
  </template>`));
  assert.equal(await loading, true);
  assert.equal(context.document.querySelector("#thing_t1_parent"), parent);
  assert.equal(parent.classList.contains("orc-comment-collapsed"), true);
  assert.equal(parent.querySelector(":scope > .orc-comment-entry > .orc-child").hidden, true);
  assert.ok(parent.querySelector("#thing_t1_child"));
  assert.equal(context.document.querySelectorAll(".orc-comment").length, 2);
  assert.equal(context.document.querySelector("#thing_t1_foreign"), null);
  assert.deepEqual(requests, [initial, replies]);
});

test("native loader failures keep classic content intact and retry the same real loader", async () => {
  const src = "https://www.reddit.com/svc/shreddit/community-more-posts/hot/?name=soccer&after=opaque";
  const requests = [];
  const context = contentContext(`<shreddit-feed>${post()}${feedPosts(24)}<faceplate-partial src="${src}"></faceplate-partial></shreddit-feed>`,
    async (url) => {
      requests.push(url);
      if (requests.length === 1) return htmlResponse("", 403);
      if (requests.length === 2) return htmlResponse("<form>Security check</form>");
      if (requests.length === 3) return htmlResponse(post());
      if (requests.length === 4) {
        return { ...htmlResponse(post("wrong1")), url: src.replace("/hot/", "/new/") };
      }
      return htmlResponse(post("next123"));
    });
  await startClassic(context);
  const button = context.document.querySelector("[data-native-more]");
  assert.equal(await context.loadNativeMore(button), false);
  assert.match(button.title, /HTTP 403/);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.equal(await context.loadNativeMore(button), false);
    assert.match(button.title, /no additional readable content/);
    assert.equal(context.document.querySelectorAll(".orc-thing").length, 25);
    assert.equal(context.document.documentElement.classList.contains("reddit-classic-active"), true);
    assert.equal(button.getAttribute("aria-disabled"), null);
  }
  assert.equal(await context.loadNativeMore(button), false);
  assert.match(button.title, /redirected/);
  assert.equal(context.document.querySelector("#thing_t3_wrong1"), null);
  assert.equal(await context.loadNativeMore(button), true);
  assert.equal(context.document.querySelectorAll(".orc-thing").length, 26);
  assert.deepEqual(requests, [src, src, src, src, src]);
});

test("native community details use the page-provided sidebar partial, not about.json", async () => {
  const src = "https://www.reddit.com/svc/shreddit/feeds/subreddit-right-rail?name=soccer";
  const requests = [];
  const html = `${feed(post())}<faceplate-partial src="${src}"></faceplate-partial>`;
  const context = contentContext(html, async (url) => {
    requests.push(url);
    return htmlResponse(`<template>
      <shreddit-subreddit-header name="football" subscribers="99999"></shreddit-subreddit-header>
      <shreddit-subreddit-header name="soccer" description="Football discussion"
        weekly-active-users="140821" weekly-contributions="2458"></shreddit-subreddit-header>
    </template>`);
  });
  await startClassic(context);
  assert.equal(context.document.querySelector(".orc-weekly-active").textContent, "140,821 weekly active users");
  assert.equal(context.document.querySelector(".orc-subscribers"), null);
  assert.equal(context.document.querySelector(".orc-sidebar-error"), null);
  assert.deepEqual(requests, [src]);

  const blocked = contentContext(html, async () => htmlResponse("", 403));
  await startClassic(blocked);
  assert.ok(blocked.document.querySelector(".orc-title"));
  assert.equal(blocked.document.querySelector(".orc-fatal"), null);
  assert.match(blocked.document.querySelector(".orc-sidebar-error").textContent, /HTTP 403/);

  const unchanged = contentContext(
    `<shreddit-subreddit-header name="soccer" description="Existing details"></shreddit-subreddit-header>${html}`,
    async () => htmlResponse("<form>Security check</form>")
  );
  await startClassic(unchanged);
  assert.match(unchanged.document.querySelector(".orc-sidebar-error")?.textContent || "",
    /no additional readable content/);
  assert.ok(unchanged.document.querySelector(".orc-title"));
});

test("cancelled community loading cannot commit its result into a cached page", async () => {
  const src = "https://www.reddit.com/svc/shreddit/feeds/subreddit-right-rail?name=soccer";
  const context = contentContext(`${feed(post())}<faceplate-partial src="${src}"></faceplate-partial>`,
    async () => htmlResponse('<shreddit-subreddit-header name="soccer" description="Late details"></shreddit-subreddit-header>'));
  const route = core.parseRedditRoute(pageUrl);
  const apiUrl = core.buildApiUrl(route, "");
  const controller = new AbortController();
  const page = await context.getPageData(apiUrl, controller.signal, route, pageUrl);
  const fetchFragment = context.fetchNativeFragment;
  context.fetchNativeFragment = async (...args) => {
    const result = await fetchFragment(...args);
    controller.abort();
    return result;
  };

  await assert.rejects(context.getCommunityData(route, controller.signal, page), { name: "AbortError" });
  assert.equal(await context.getPageData(apiUrl, new AbortController().signal, route, pageUrl), page);
  assert.equal(page.loadedPartials.size, 0);
  assert.equal(core.readCommunityData(page.document, route), null);
});

test("navigating away aborts a native loader without changing another page or its cached source", async () => {
  const src = "https://www.reddit.com/svc/shreddit/community-more-posts/hot/?name=soccer&after=opaque";
  const nextUrl = `${pageUrl}new/`;
  let release;
  let partialSignal;
  const requests = [];
  const context = contentContext(`<shreddit-feed>${post()}${feedPosts(24)}<faceplate-partial src="${src}"></faceplate-partial></shreddit-feed>`,
    async (url, options) => {
      requests.push(url);
      if (url === src) {
        partialSignal = options.signal;
        return new Promise((resolve) => { release = resolve; });
      }
      return htmlResponse(feed(post("new123")));
    });
  await startClassic(context);
  const loading = context.loadNativeMore(context.document.querySelector("[data-native-more]"));
  assert.equal(await context.navigateClassic(nextUrl), true);
  assert.equal(partialSignal.aborted, true);
  release(htmlResponse(post("late123")));
  assert.equal(await loading, false);
  assert.ok(context.document.querySelector("#thing_t3_new123"));
  assert.equal(context.document.querySelector("#thing_t3_late123"), null);
  assert.equal(await context.navigateClassic(pageUrl, { historyMode: "none" }), true);
  assert.equal(context.document.querySelectorAll(".orc-thing").length, 25);
  assert.equal(context.document.querySelector("[data-native-more]").getAttribute("aria-disabled"), null);
  assert.deepEqual(requests, [src, nextUrl]);
});

test("native loader discovery rejects unrelated, cross-origin, promoted, and non-GET partials", () => {
  const src = "/svc/shreddit/community-more-posts/hot/?name=soccer";
  const document = documentFor(`<shreddit-feed>${post()}
    <faceplate-partial src="${src}"></faceplate-partial>
    <faceplate-partial src="https://example.com${src}"></faceplate-partial>
    <faceplate-partial src="${src}" method="POST"></faceplate-partial>
    <faceplate-partial src="${src.replace("soccer", "football")}"></faceplate-partial>
    ${post("ad123", "is-promoted", `<faceplate-partial src="${src}&ad=true"></faceplate-partial>`)}
  </shreddit-feed>`);
  const loaders = core.readPageLoaders(document, route, pageUrl);
  assert.equal(loaders.length, 1);
  assert.equal(loaders[0].url, `https://www.reddit.com${src}`);
});

test("POST more-comments partials send hidden cursor payloads and ignore invalid or non-comment partials", async () => {
  const threadUrl = `${pageUrl}comments/abc123/a_match_report/`;
  const commentsRoute = core.parseRedditRoute(threadUrl);
  const sharedSrc = "https://www.reddit.com/svc/shreddit/more-comments/soccer/t3_abc123?sort=CONFIDENCE&startingDepth=2";
  const topSrc = "https://www.reddit.com/svc/shreddit/more-comments/soccer/t3_abc123?top-level=1&comments-remaining=75";
  const requests = [];
  const html = `${post()}
    <template for="s_1">
      <shreddit-comment-tree post-id="t3_abc123">
        <shreddit-comment thingId="t1_root1" postId="t3_abc123" depth="0" author="alice" score="10">
          <div slot="commentMeta"><faceplate-timeago ts="2026-10-20T13:00:00Z"></faceplate-timeago></div>
          <div slot="comment"><p>Root one</p></div>
          <faceplate-partial src="/svc/shreddit/user-hover-card/alice" loading="programmatic"></faceplate-partial>
          <faceplate-partial src="/svc/shreddit/comment-share-menu" loading="programmatic"></faceplate-partial>
          <faceplate-partial src="${sharedSrc}" method="post"></faceplate-partial>
          <faceplate-partial src="${sharedSrc}" method="post" slot="children">
            <input type="hidden" name="cursor" value="cur_a">
            <button type="button"><faceplate-number number="2"></faceplate-number> more replies</button>
          </faceplate-partial>
        </shreddit-comment>
        <shreddit-comment thingId="t1_root2" postId="t3_abc123" depth="0" author="bob" score="5" created="2026-10-20T13:05:00Z">
          <div slot="comment"><p>Root two</p></div>
          <faceplate-partial src="${sharedSrc}" method="post" slot="children">
            <input type="hidden" name="cursor" value="cur_b">
            <button type="button"><faceplate-number number="1"></faceplate-number> more reply</button>
          </faceplate-partial>
        </shreddit-comment>
        <faceplate-partial id="top-level-more-comments-partial" src="${topSrc}" method="post">
          <input type="hidden" name="cursor" value="cur_top">
        </faceplate-partial>
      </shreddit-comment-tree>
    </template>`;

  const prepared = core.preparePageDocument(documentFor(html));
  const loaders = core.readPageLoaders(prepared, commentsRoute, threadUrl);
  assert.equal(loaders.length, 3);
  assert.deepEqual(loaders.map((l) => [l.method, l.body, l.parentId, l.count]), [
    ["POST", "cursor=cur_a", "t1_root1", 2],
    ["POST", "cursor=cur_b", "t1_root2", 1],
    ["POST", "cursor=cur_top", "t3_abc123", 75]
  ]);

  let failFirst = true;
  const context = contentContext(html, async (url, options) => {
    requests.push({ url, options });
    if (options.body === "cursor=cur_a") {
      if (failFirst) {
        failFirst = false;
        return htmlResponse("", 503);
      }
      return htmlResponse(`<shreddit-comment thingId="t1_rep1" postId="t3_abc123" parentId="t1_root1"
        depth="1" author="carol" score="4" created="2026-10-20T13:10:00Z">
        <div slot="comment"><p>Reply one</p></div>
      </shreddit-comment>`);
    }
    if (options.body === "cursor=cur_b") {
      return htmlResponse(`<shreddit-comment thingId="t1_rep2" postId="t3_abc123" parentId="t1_root2"
        depth="1" author="dave" score="3" created="2026-10-20T13:12:00Z">
        <div slot="comment"><p>Reply two</p></div>
      </shreddit-comment>`);
    }
    assert.equal(url, topSrc);
    assert.equal(options.body, "cursor=cur_top");
    return htmlResponse(nativeComment("root3", "t3_abc123"));
  }, threadUrl);
  await startClassic(context);

  const root1 = context.document.querySelector("#thing_t1_root1");
  const root2 = context.document.querySelector("#thing_t1_root2");
  const link1 = root1.querySelector("[data-native-more]");
  const link2 = root2.querySelector("[data-native-more]");
  const topLink = context.document.querySelector(".orc-comment-list > .orc-more-comments [data-native-more]");
  assert.equal(link1.textContent, "load more comments (2 replies)");
  assert.equal(link2.textContent, "load more comments (1 reply)");
  assert.equal(topLink.textContent, "load more comments (75 comments)");
  assert.ok(root1.querySelector("time[datetime]"));

  assert.equal(await context.loadNativeMore(link1), false);
  assert.match(link1.title, /HTTP 503/);
  assert.equal(await context.loadNativeMore(link1), true);
  assert.ok(root1.querySelector("#thing_t1_rep1"));
  assert.equal(await context.loadNativeMore(link2), true);
  assert.ok(root2.querySelector("#thing_t1_rep2"));
  assert.equal(await context.loadNativeMore(topLink), true);
  assert.ok(context.document.querySelector("#thing_t1_root3"));
  assert.equal(context.document.querySelectorAll(".orc-comment").length, 5);
  assert.ok(requests.every((r) =>
    r.options.method === "POST" &&
    r.options.headers["Content-Type"] === "application/x-www-form-urlencoded"
  ));
});

test("lazy /svc/shreddit/comments partials, sort dropdown paths, and unstreamed comment pages hydrate cleanly", async () => {
  const threadUrl = `${pageUrl}comments/abc123/a_match_report/?sort=top`;
  const commentsPartial = "https://www.reddit.com/svc/shreddit/comments/r/soccer/t3_abc123?render-mode=partial&sort=top";
  const partialHtml = `<shreddit-comment-tree post-id="t3_abc123">
    ${nativeComment("first", "t3_abc123")}
  </shreddit-comment-tree>`;

  // 1. Explicit <faceplate-partial src="/svc/shreddit/comments/...">
  const fpRequests = [];
  const fpContext = contentContext(
    `${post()}<shreddit-comment-tree post-id="t3_abc123"></shreddit-comment-tree>
     <faceplate-partial src="/svc/shreddit/comments/r/soccer/t3_abc123?render-mode=partial&amp;sort=top"></faceplate-partial>`,
    async (url) => {
      fpRequests.push(url);
      return htmlResponse(partialHtml);
    },
    threadUrl
  );
  await startClassic(fpContext);
  assert.ok(fpContext.document.querySelector("#thing_t1_first"));
  assert.deepEqual(fpRequests, [commentsPartial]);

  // 2. Page-provided <shreddit-comments-sort-dropdown path="/svc/shreddit/comments/..."> when no inline comments exist
  const dropdownRequests = [];
  const dropdownContext = contentContext(
    `${post()}<shreddit-comments-sort-dropdown path="/svc/shreddit/comments/r/soccer/abc123?render-mode=partial"></shreddit-comments-sort-dropdown>`,
    async (url) => {
      dropdownRequests.push(url);
      return htmlResponse(partialHtml);
    },
    threadUrl
  );
  await startClassic(dropdownContext);
  assert.ok(dropdownContext.document.querySelector("#thing_t1_first"));
  assert.deepEqual(dropdownRequests, [
    "https://www.reddit.com/svc/shreddit/comments/r/soccer/abc123?render-mode=partial&sort=top"
  ]);

  // 3. Unstreamed <suspense-placeholder name="TopComments"> falls back to /svc/shreddit/comments/... partial
  const fallbackRequests = [];
  const fallbackContext = contentContext(
    `${post()}<suspense-placeholder id="s_1" name="TopComments"><shreddit-loading></shreddit-loading></suspense-placeholder>`,
    async (url) => {
      fallbackRequests.push(url);
      return htmlResponse(partialHtml);
    },
    threadUrl
  );
  await startClassic(fallbackContext);
  assert.ok(fallbackContext.document.querySelector("#thing_t1_first"));
  assert.deepEqual(fallbackRequests, [commentsPartial]);

  // 4. Live <shreddit-app> suspense placeholder waits briefly and accepts hydrated comments without fetching
  const hydratedContext = contentContext(
    `<shreddit-app>${post()}<suspense-placeholder id="s_1" name="TopComments"></suspense-placeholder></shreddit-app>`,
    async () => { throw new Error("Hydrated comments should not need an extra fetch"); },
    threadUrl
  );
  const hydrating = startClassic(hydratedContext);
  await new Promise((resolve) => setImmediate(resolve));
  hydratedContext.document.querySelector("suspense-placeholder").replaceWith(
    hydratedContext.document.importNode(documentFor(partialHtml).body.firstChild, true)
  );
  await hydrating;
  assert.ok(hydratedContext.document.querySelector("#thing_t1_first"));

  // 5. Genuinely zero-comment posts do not request a comment partial
  const zeroContext = contentContext(
    `${post().replace('comment-count="42"', 'comment-count="0"')}<shreddit-comments-sort-dropdown path="/svc/shreddit/comments/r/soccer/abc123?render-mode=partial"></shreddit-comments-sort-dropdown>`,
    async () => { throw new Error("Zero-comment posts must not request comments"); },
    threadUrl
  );
  await startClassic(zeroContext);
  assert.equal(zeroContext.document.querySelectorAll(".orc-comment").length, 0);
  assert.equal(zeroContext.document.querySelector(".orc-more-comments"), null);
});
