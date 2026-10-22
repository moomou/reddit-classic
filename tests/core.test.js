"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../extension/core.js");

test("parses subreddit listing, search, and comment routes", () => {
  assert.deepEqual(core.parseRedditRoute("https://www.reddit.com/r/soccer/"), {
    kind: "listing",
    subreddit: "soccer",
    sort: "hot",
    apiPath: "/r/soccer/hot.json"
  });

  assert.equal(
    core.parseRedditRoute("https://www.reddit.com/r/soccer/new/").sort,
    "new"
  );

  assert.deepEqual(
    core.parseRedditRoute(
      "https://www.reddit.com/r/soccer/search?q=goal&restrict_sr=on&sort=new"
    ),
    {
      kind: "search",
      subreddit: "soccer",
      sort: "new",
      query: "goal",
      apiPath: "/r/soccer/search.json"
    }
  );

  assert.deepEqual(
    core.parseRedditRoute(
      "https://www.reddit.com/r/soccer/comments/abc123/a_title/def456/?sort=new"
    ),
    {
      kind: "comments",
      subreddit: "soccer",
      postId: "abc123",
      commentId: "def456",
      sort: "new",
      apiPath: "/r/soccer/comments/abc123/a_title/def456.json"
    }
  );
});

test("rejects other origins and unsupported or malformed subreddit routes", () => {
  const rejected = [
    "https://old.reddit.com/r/soccer/",
    "https://example.com/r/soccer/",
    "http://www.reddit.com/r/soccer/",
    "https://www.reddit.com/user/spez/",
    "https://www.reddit.com/r/a/",
    "https://www.reddit.com/r/soccer/wiki/rules/",
    "https://www.reddit.com/r/soccer/comments/",
    "https://www.reddit.com/r/soccer/comments/not-valid!/title/"
  ];

  for (const value of rejected) {
    assert.equal(core.parseRedditRoute(value), null, value);
  }
});

test("listing sort parameters select explicit native and JSON routes without losing opaque cursors", () => {
  const input = "https://www.reddit.com/r/soccer/?sort=new&cursor=opaque%2Fone%3D&t=week&jsc_token=private";
  const route = core.parseRedditRoute(input);
  assert.equal(route.sort, "new");
  const native = new URL(core.buildPageUrl(input));
  assert.equal(native.pathname, "/r/soccer/new/");
  assert.equal(native.searchParams.get("cursor"), "opaque/one=");
  assert.equal(native.searchParams.get("t"), "week");
  assert.equal(native.searchParams.has("sort"), false);
  assert.equal(native.searchParams.has("jsc_token"), false);
  assert.equal(new URL(core.buildApiUrl(route), core.REDDIT_ORIGIN).pathname, "/r/soccer/new.json");
  assert.equal(core.buildPageUrl("https://www.reddit.com/r/soccer/"),
    "https://www.reddit.com/r/soccer/hot/");
  assert.equal(core.buildPageUrl("https://www.reddit.com/r/soccer/hot/?sort=new"),
    "https://www.reddit.com/r/soccer/hot/");
});

test("builds API URLs with only supported parameters", () => {
  const route = core.parseRedditRoute(
    "https://www.reddit.com/r/soccer/search?q=goal"
  );
  const apiUrl = core.buildApiUrl(
    route,
    "?q=last-minute+goal&sort=top&t=week&jsc_token=secret&after=t3_abc"
  );
  const parsed = new URL(apiUrl, core.REDDIT_ORIGIN);

  assert.equal(parsed.pathname, "/r/soccer/search.json");
  assert.equal(parsed.searchParams.get("q"), "last-minute goal");
  assert.equal(parsed.searchParams.get("sort"), "top");
  assert.equal(parsed.searchParams.get("t"), "week");
  assert.equal(parsed.searchParams.get("after"), "t3_abc");
  assert.equal(parsed.searchParams.get("raw_json"), "1");
  assert.equal(parsed.searchParams.get("limit"), "25");
  assert.equal(parsed.searchParams.get("restrict_sr"), "on");
  assert.equal(parsed.searchParams.has("jsc_token"), false);
});

test("builds next and previous listing URLs without mixing cursors", () => {
  const listing = {
    after: "t3_next",
    before: null,
    dist: 25,
    children: [
      { data: { name: "t3_first" } },
      { data: { name: "t3_last" } }
    ]
  };

  assert.deepEqual(
    core.buildPaginationUrls(
      "https://www.reddit.com/r/soccer/new/?after=t3_old&count=25&t=day",
      listing
    ),
    {
      next: "/r/soccer/new/?count=50&t=day&after=t3_next",
      previous: "/r/soccer/new/?count=0&t=day&before=t3_first"
    }
  );

  assert.deepEqual(
    core.buildPaginationUrls(
      "https://www.reddit.com/r/soccer/?solution=abc&js_challenge=1&jsc_token=private",
      listing
    ),
    {
      next: "/r/soccer/?after=t3_next&count=25",
      previous: null
    }
  );

  assert.deepEqual(
    core.buildPaginationUrls(
      "https://www.reddit.com/r/soccer/?before=t3_page_two&count=0",
      {
        after: null,
        before: null,
        dist: 25,
        children: [
          { data: { name: "t3_first" } },
          { data: { name: "t3_last" } }
        ]
      }
    ),
    {
      next: "/r/soccer/?count=25&after=t3_last",
      previous: null
    }
  );
});

test("formats old Reddit metadata consistently", () => {
  assert.equal(core.formatNumber(8795801), "8,795,801");
  assert.equal(core.formatScore(999), "999");
  assert.equal(core.formatScore(7265), "7.3k");
  assert.equal(core.formatScore(20353), "20k");
  assert.equal(core.formatRelativeTime(9_990, 10_000), "10 seconds ago");
  assert.equal(core.formatRelativeTime(6_400, 10_000), "1 hour ago");
  assert.equal(core.formatRelativeTime(2_800, 10_000), "2 hours ago");
  assert.equal(core.formatCommunityAge(0, 63_113_904), "2 years");
  assert.equal(core.pluralize(1, "comment"), "1 comment");
  assert.equal(core.pluralize(1250, "comment"), "1,250 comments");
  assert.equal(core.stripFlairEmoji(":n_goal: Goal Clip"), "Goal Clip");
});

test("accepts only HTTP URLs and extracts readable domains", () => {
  assert.equal(
    core.safeHttpUrl("/r/soccer/", "https://www.reddit.com"),
    "https://www.reddit.com/r/soccer/"
  );
  assert.equal(core.safeHttpUrl(""), null);
  assert.equal(core.safeHttpUrl(undefined), null);
  assert.equal(core.safeHttpUrl("javascript:alert(1)"), null);
  assert.equal(core.safeHttpUrl("data:text/html,test"), null);
  assert.equal(
    core.cleanRedditUrl(
      "https://www.reddit.com/r/soccer/?sort=new&jsc_token=private&solution=abc"
    ),
    "https://www.reddit.com/r/soccer/?sort=new"
  );
  assert.equal(core.domainFromUrl("https://www.bbc.co.uk/sport/football"), "bbc.co.uk");
  assert.equal(core.domainFromUrl("not a url"), "");
});

test("nests flat more-comments responses and removes duplicates", () => {
  const parent = {
    kind: "t1",
    data: {
      id: "parent",
      name: "t1_parent",
      parent_id: "t3_post",
      replies: ""
    }
  };
  const child = {
    kind: "t1",
    data: {
      id: "child",
      name: "t1_child",
      parent_id: "t1_parent",
      replies: ""
    }
  };
  const more = {
    kind: "more",
    data: {
      id: "more",
      parent_id: "t1_child",
      children: ["grandchild"],
      count: 1
    }
  };

  const result = core.nestCommentThings([child, parent, child, more]);

  assert.equal(result.length, 1);
  assert.equal(result[0].data.id, "parent");
  assert.equal(result[0].data.replies.data.children[0].data.id, "child");
  assert.equal(
    result[0].data.replies.data.children[0].data.replies.data.children[0].kind,
    "more"
  );
});
