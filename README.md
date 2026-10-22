# Reddit Classic

Reddit Classic is a Firefox extension that replaces supported
`www.reddit.com/r/*` pages with a compact, desktop-focused interface inspired by
old Reddit. It renders content from the normal Reddit page and uses the page's
own HTML loading URLs for navigation, more posts, and additional comments.
Readable pages do not depend on Reddit's JSON API.

## Use Reddit Classic

1. Download the ZIP from the
   [latest release](https://github.com/moomou/reddit-classic/releases/latest)
   and extract it.
2. In Firefox, open `about:debugging#/runtime/this-firefox`.
3. Select **Load Temporary Add-on**, then choose `manifest.json` from the
   extracted directory.
4. Open a supported page such as `https://www.reddit.com/r/firefox/`. Reddit
   Classic replaces the page automatically.
5. Browse listings, search results, and comment threads normally. Browser
   back/forward navigation remains available. Supported pages stay in the
   classic interface, including loading, blocked-access, and error states.

The release ZIP is unsigned, so Firefox removes this temporary installation
when the browser restarts. Permanent installation in release Firefox requires
Mozilla signing.

After replacing a temporary add-on, open a fresh Reddit tab or fully reload
existing Reddit tabs. In-place navigation and **Retry in classic view** retry
page data; they do not restart the content scripts or install an updated build.
The classic footer and startup error heading show the installed add-on version.

## Features

- Hot, new, rising, controversial, top, and gilded subreddit listings
- Subreddit search results
- Compact link, text, image, gallery, and video posts with expandos
- Threaded comment pages, comment sorting, and "load more" support
- Community details, correctly labeled statistics, search, and classic pagination
- In-place navigation with working browser back and forward controls
- Classic-only loading, error, and retry states without switching to modern Reddit

Unsupported routes, including wiki pages and non-subreddit pages, are left
unchanged. Actions that require an authenticated Reddit account lead to Reddit's
login flow rather than pretending to succeed.

### How pages load

Listings use Reddit's explicit selected-sort page, such as
`/r/soccer/hot/`, rather than labeling a remembered/default community feed as
Hot. Query-based listing sorts select the corresponding explicit sort as well.
The existing document is reused only when its actual URL matches that source;
otherwise Classic fetches the requested normal HTML page. Ranked posts come
from native feed containers and validated feed responses, not unrelated cards
elsewhere on the page.

Classic reads the page after its HTML has finished parsing, including content
inside Reddit's streamed templates. It does not request listing JSON or
`about.json` when that page supplies readable content. A lazy initial feed,
subreddit details, pagination, and additional comments use the same-origin HTML
loading URLs supplied by the page, not guessed API endpoints. Listing loaders
must match the requested feed family, community, sort, and time window.
Continuation cursors remain opaque. Reddit's ordered batches are appended
without locally recomputing Hot or letting sidebar updates reorder the feed.
Existing expanded previews, collapsed comments, and unfinished searches survive
loading more content.

Small initial batches are not treated as complete classic pages. Listing and
search startup follows page-provided continuations toward 25 unique posts,
including popular/all feeds, and reads every streamed feed chunk rather than
only the first feed element. A genuinely short feed stays short when Reddit
ends it. If continued loading fails, existing posts remain visible with the
actual error and a retryable next control.

The modern interface stays hidden. Missing scores, dates, and counts remain
unknown rather than becoming fabricated zeroes. Weekly activity is labeled as
weekly activity, not subscriber or online-user counts. Media previews use the
image and video sources delivered with each post.

JSON remains a compatibility backstop only when no readable page content or
initial HTML loader is available. Native rendering is normal operation, not a
degraded mode with a blanket warning. Actual access or loading errors have
classic-only retry controls; failed navigation keeps the preceding page visible.
The extension cannot supply content Reddit does not deliver or bypass sign-in
and security restrictions.

## Install from source

Requirements:

- Node.js 20 or newer
- Firefox 142 or newer

Install dependencies and build the extension:

```sh
npm ci
npm run build
```

The unsigned archive is written to `dist/`. To load the source directly during
development:

1. Open `about:debugging#/runtime/this-firefox`.
2. Select **Load Temporary Add-on**.
3. Select `extension/manifest.json`.
4. Open a supported URL such as `https://www.reddit.com/r/firefox/`.

## Privacy

Reddit Classic:

- runs only on `https://www.reddit.com/r/*`;
- requests data only from Reddit;
- sends no telemetry;
- uses no third-party analytics or services; and
- stores no browsing history.

The extension uses the browser's existing Reddit session for same-origin
requests. It does not ask for a Reddit token or any other credential.

## Development

```sh
npm test          # Node-based unit tests
npm run lint      # JavaScript syntax checks and web-ext validation
npm run build     # tests, lint, and unsigned extension archive
```

The implementation is split into:

- `extension/core.js` for route parsing, URL construction, formatting,
  comment-tree helpers, streamed HTML parsing, and native page data and loaders;
- `extension/content.js` for rendering and browser interaction;
- `extension/classic.css` for the classic desktop presentation; and
- `tests/` for portable rendering, native loading, and blocked-access regressions.

The project overview used by GitHub Pages lives in `docs/`.

The content script loads only `core.js` and `content.js`. Page-data parsing is
bundled into the core rather than depending on an additional script/global.
Core also supplies the earlier reader name for older content scripts during
updates.

## License

MIT. See [LICENSE](LICENSE).

Reddit is a trademark of Reddit, Inc. This project is independent and is not
affiliated with, endorsed by, or sponsored by Reddit.
