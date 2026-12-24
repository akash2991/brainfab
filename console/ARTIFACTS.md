# Project HTML artifacts (FAC-68)

## S1 integration

Mount `require('./lib/artifact-routes').artifactRoutes` in the async `console/server.js` request handler, **after any Factory authorization and before static-file fallback**:

```js
if (await artifactRoutes(req, res)) return;
```

On the selected project page add a normal **Artifacts** link to `/artifacts/${encodeURIComponent(factory.id)}/`. Use the registered factory ID, not a checkout path, repository name, Linear team or display label. Open the link as a top-level navigation; do not embed the catalog or viewer wrapper in an iframe. The handler renders its own catalog, empty state, viewer and return link. No snapshot schema, shared navigation state, static asset registration, separate web host or service is needed. The stable viewer URL uses a hash of the project-relative entry path. Never bookmark the nested frame URL: it expires when HEAD changes or the console restarts.

## What appears

The selected local checkout's **committed HEAD** is the source. Files need not be pushed. By default, regular `.html` and `.htm` files in `docs/`, `tasks/`, `.lavish/` and `artifacts/` (including nested package docs) appear. To register a differently located page or assets, commit a project-root `factory-artifacts.json`:

```json
{
  "reports/demo.html": { "assets": ["reports/theme.css", "reports/app.mjs", "reports/images/example.png"] }
}
```

Entries and assets are project-relative; list transitive imports, fonts and CSS images too. Inside the HTML use ordinary relative URLs, not absolute filesystem paths or `/` URLs. Files in `<stem>.assets/` alongside the entry, and direct assets alongside a root `.lavish/` entry, register automatically. Supported asset extensions: `js`, `mjs`, `css`, `png`, `webp`, `gif`, `jpg`, `jpeg`, `svg`, `ico`, `woff`, `woff2`. Data and configuration should be embedded in the document, not fetched at runtime. No API tokens or secrets belong in an artifact. No checkout scan publishes files, and no artifact is copied to GitHub, Linear or another service. Uncommitted drafts, symlinks, submodules, vendor/node_modules, hidden paths other than `.lavish`, unsupported filename characters and blobs over 8 MiB are not served. A missing/invalid manifest entry fails closed. Projects with very large trees can exceed the Git inventory size/time limit and receive a 503.

## Deployment boundary

This is for the **existing single-user, loopback-bound Factory**. Only registered IDs select roots. The handler reads known Git blob IDs, never client-supplied filesystem paths. Asset grants are bound to project, checkout, revision, and entry. Responses are not cacheable. Direct document loads are refused: Factory's wrapper loads it in a script-enabled, opaque-origin sandbox without same-origin, top-navigation, forms, or popup permission. CSP blocks remote dependencies, `fetch`, workers and subframes; only approved local script/style/image/font assets load. Use a current browser with Fetch Metadata support. Pages requiring a CDN, network APIs or persistent storage must be made self-contained. This is browser isolation, not a guarantee that arbitrary hostile JavaScript cannot consume CPU or attempt outbound navigation within its frame.

Do not tunnel, publish, or reverse proxy this service. The handler rejects non-loopback peers/Host values and forwarding headers; those checks are not identity or multi-tenant authorization. If Factory becomes remotely hosted, implement authenticated per-project access and a separate credential-free artifact origin before enabling this route there.

## Verification

`node --test console/test/artifacts-test.js` exercises discovery, explicit registration, symlink/draft exclusion, stable viewer links, revision invalidation, asset allowlists and cross-project grant rejection. Set `ARTIFACT_PLAYWRIGHT` to an installed `playwright-core` module and `CHROME_BIN` to Chrome to additionally verify real module loading, CSS rendering, button interaction and blocked parent DOM access. All fixtures are generated in a private temporary directory; no real project HTML is included.
