import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { SITE_URL, SiteBuildError, buildSite, createSlugger, docUrl } from "../tools/build-site.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function tempDir(t, prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t, files) {
  const root = tempDir(t, "drive-it-site-fixture-");
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, ...name.split("/"));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return root;
}

const ids = (html) => new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]));
const hrefs = (html) => [...html.matchAll(/\shref="([^"]+)"/g)].map((match) => match[1]);

test("slugs follow GitHub's heading anchors", () => {
  const slug = createSlugger();
  assert.equal(slug("Require dry run"), "require-dry-run");
  assert.equal(slug("Windows (MSI)"), "windows-msi");
  assert.equal(slug("Workspace and outside-root decisions"), "workspace-and-outside-root-decisions");
  assert.equal(slug("save_script & get_script"), "save_script--get_script");
  assert.equal(slug("Use"), "use");
  assert.equal(slug("Use"), "use-1");
  assert.equal(slug("Use"), "use-2");
  assert.equal(slug("Use 1"), "use-1-1");
});

test("the repository's docs build into one page each, with every in-site link resolving", (t) => {
  const out = path.join(tempDir(t, "drive-it-site-"), "_site");
  const { urls } = buildSite({ root: REPO, out });

  const sources = readdirSync(path.join(REPO, "docs")).filter((name) => name.endsWith(".md"));
  for (const name of sources) {
    const page = path.join(out, ...docUrl(name).split("/").filter(Boolean), "index.html");
    assert.ok(existsSync(page), `${name} has a page`);
    assert.ok(urls.includes(docUrl(name)), `${name} is in the sitemap`);
  }
  assert.ok(!readdirSync(out).some((name) => name.endsWith(".md")), "the Markdown sources are not published");
  assert.ok(existsSync(path.join(out, "assets", "site.css")));
  assert.ok(existsSync(path.join(out, ".nojekyll")));

  const sitemap = readFileSync(path.join(out, "sitemap.xml"), "utf8");
  assert.equal([...sitemap.matchAll(/<loc>/g)].length, urls.length);

  // Every root-relative link in every generated page and the home page lands on a page and, with a
  // #anchor, on an element with that id.
  const pages = ["/", ...urls.filter((url) => url !== "/")];
  const titles = new Set();
  const descriptions = new Set();
  for (const url of pages) {
    const html = readFileSync(path.join(out, ...url.split("/").filter(Boolean), "index.html"), "utf8");
    const canonical = SITE_URL + url;
    assert.ok(sitemap.includes(`<loc>${canonical}</loc>`));
    assert.deepEqual([...html.matchAll(/<link rel="canonical" href="([^"]+)"/g)].map(m => m[1]), [canonical]);
    assert.ok(html.includes(`<meta property="og:url" content="${canonical}">`));
    const title = html.match(/<title>([^<]+)<\/title>/)?.[1];
    const description = html.match(/<meta name="description" content="([^"]+)"/)?.[1];
    assert.ok(title && !titles.has(title), `distinct title for ${url}`);
    assert.ok(description && !descriptions.has(description), `distinct description for ${url}`);
    titles.add(title);
    descriptions.add(description);
    for (const href of hrefs(html).filter((value) => value.startsWith("/docs/"))) {
      const [target, anchor] = href.split("#");
      const file = path.join(out, ...target.split("/").filter(Boolean), "index.html");
      assert.ok(existsSync(file), `${url} links to ${href}, which exists`);
      if (anchor) assert.ok(ids(readFileSync(file, "utf8")).has(anchor), `${url} links to ${href}, whose anchor exists`);
    }
  }
  const home = readFileSync(path.join(out, "index.html"), "utf8");
  const app = JSON.parse(home.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
  assert.equal(app["@type"], "SoftwareApplication");
  assert.equal(app.url, SITE_URL + "/");
  assert.equal(app.softwareHelp.url, SITE_URL + docUrl("install.md"));
  assert.match(home, /<a class="video-play" href="https:\/\/www\.youtube\.com\/watch\?v=/);
  assert.match(home, /<nav class="site-nav"[^>]*>[\s\S]*<a href="\/docs\/">Docs<\/a>[\s\S]*<\/nav>/);
});

test("links are rewritten for the site, alerts become callouts, tables scroll", (t) => {
  const root = fixture(t, {
    "README.md": "# Project\n\n## Install\n\nText.\n",
    "LICENSE": "MIT\n",
    "src/a b.cs": "class A {}\n",
    "docs/README.md": "# Docs\n\nThe index.\n\n- [First](first.md): one.\n- [Second](second.md): two.\n",
    "docs/first.md": [
      "# First",
      "",
      "The lead, with `code` and a [link](second.md).",
      "",
      "## Details",
      "",
      "[same page](#details) [other doc](second.md#more-detail) [readme](../README.md#install)",
      "[readme root](../README.md) [license](../LICENSE) [source](../src/a%20b.cs) [folder](../src)",
      "[external](https://example.com/x.md) [index](README.md)",
      "",
      "> [!CAUTION]",
      "> Be careful.",
      "",
      "| A | B |",
      "|---|---|",
      "| 1 | 2 |",
      "",
      "```mermaid",
      "graph TD; A-->B",
      "```",
      "",
    ].join("\n"),
    "docs/second.md": "# Second\n\nLead.\n\n## More detail\n",
    "docs/assets/site.css": "body {}\n",
  });
  const out = path.join(root, "_site");
  buildSite({ root, out });

  const first = readFileSync(path.join(out, "docs", "first", "index.html"), "utf8");
  const links = hrefs(first);
  for (const expected of [
    "#details",
    "/docs/second/#more-detail",
    "https://github.com/jedbjorn/drive-it#install",
    "https://github.com/jedbjorn/drive-it",
    "https://github.com/jedbjorn/drive-it/blob/main/LICENSE",
    "https://github.com/jedbjorn/drive-it/blob/main/src/a%20b.cs",
    "https://github.com/jedbjorn/drive-it/tree/main/src",
    "https://example.com/x.md",
    "/docs/",
    "https://github.com/jedbjorn/drive-it/blob/main/docs/first.md",
  ]) {
    assert.ok(links.includes(expected), `links include ${expected}`);
  }
  assert.ok(ids(first).has("details"));
  assert.match(first, /<div class="callout callout-caution" role="note">\s*<p class="callout-title">Caution<\/p>\s*<p>Be careful.<\/p>/);
  assert.doesNotMatch(first, /\[!CAUTION\]/);
  assert.match(first, /<div class="table-wrap"[^>]*>\s*<table>/);
  assert.match(first, /<pre tabindex="0" data-lang="mermaid"><code class="language-mermaid">graph TD; A--&gt;B<\/code><\/pre>/);
  assert.match(first, /<meta name="description" content="The lead, with code and a link.">/);
  assert.match(first, /<link rel="canonical" href="https:\/\/drive-it.designs-os.com\/docs\/first\/">/);
  assert.match(first, /<title>First – Drive-It documentation<\/title>/);
  assert.match(first, /<a href="\/docs\/first\/" aria-current="page">First<\/a>/);
  assert.ok(!existsSync(path.join(out, "README.md")));
});

test("a link to a missing file or anchor fails the build and names it", (t) => {
  const root = fixture(t, {
    "README.md": "# Project\n\n## Install\n",
    "docs/README.md": "# Docs\n\n- [First](first.md): one.\n",
    "docs/first.md": [
      "# First",
      "",
      "[gone](gone.md) [bad anchor](README.md#nowhere) [readme anchor](../README.md#uninstall) [here](#nothing)",
      "",
    ].join("\n"),
  });
  const out = path.join(root, "_site");
  assert.throws(() => buildSite({ root, out }), (error) => {
    assert.ok(error instanceof SiteBuildError);
    assert.match(error.message, /Broken links in the docs \(4\)/);
    assert.match(error.message, /docs\/first\.md: link "gone\.md": docs\/gone\.md does not exist/);
    assert.match(error.message, /docs\/README\.md has no heading with the anchor #nowhere/);
    assert.match(error.message, /README\.md has no heading with the anchor #uninstall/);
    assert.match(error.message, /link "#nothing": no heading with the anchor #nothing in this doc/);
    return true;
  });
  assert.ok(!existsSync(out), "nothing is written when a link is broken");
});

test("code spans keep their text in anchors, tables are named by their section, permalinks stay out of the heading's name", (t) => {
  const root = fixture(t, {
    "README.md": "# Project\n",
    "docs/README.md": "# Docs\n\n- [First](first.md): one.\n",
    "docs/first.md": "# First\n\nLead.\n\n## The `&amp;` code\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n[back](#the-amp-code)\n",
  });
  const out = path.join(root, "_site");
  buildSite({ root, out });
  const html = readFileSync(path.join(out, "docs", "first", "index.html"), "utf8");
  assert.ok(ids(html).has("the-amp-code"), "GitHub keeps a code span's text as written when it slugs a heading");
  assert.match(html, /role="region" aria-label="Table: The &amp;amp; code"/);
  assert.match(html, /<a class="heading-link" href="#the-amp-code" aria-hidden="true" tabindex="-1">#<\/a>/);
  assert.doesNotMatch(html, /Permalink:/);
});

test("a malformed %-escape is a broken link, and a heading may not take the page's own ids", (t) => {
  const malformed = fixture(t, {
    "README.md": "# Project\n",
    "docs/README.md": "# Docs\n\n- [First](first.md): one.\n",
    "docs/first.md": "# First\n\n[bad](b%ZZ.md) [bad anchor](#a%ZZ)\n",
  });
  assert.throws(() => buildSite({ root: malformed, out: path.join(malformed, "_site") }), (error) => {
    assert.ok(error instanceof SiteBuildError);
    assert.match(error.message, /link "b%ZZ\.md": malformed %-escape/);
    assert.match(error.message, /link "#a%ZZ": malformed %-escape/);
    return true;
  });

  const reserved = fixture(t, {
    "README.md": "# Project\n",
    "docs/README.md": "# Docs\n\n- [First](first.md): one.\n",
    "docs/first.md": "# First\n\n## Main\n\nText.\n",
  });
  assert.throws(() => buildSite({ root: reserved, out: path.join(reserved, "_site") }), /docs\/first\.md: the heading anchor #main is reserved/);
});

test("download buttons select the matching setup EXE and fall back for older releases", async () => {
  const script = readFileSync(path.join(REPO, "docs/assets/site.js"), "utf8");
  const home = readFileSync(path.join(REPO, "docs/index.html"), "utf8");
  assert.match(home, /data-installer/);
  for (const [files, expected] of [
    [["DriveIt-1.0.0.msi", "Other.exe", "DriveIt-1.0.0.exe"], "DriveIt-1.0.0.exe"],
    [["DriveIt-1.0.0.msi"], "DriveIt-1.0.0.msi"],
    [["DriveIt-0.1.0.exe"], "releases/latest"],
  ]) {
    const link = { href: "releases/latest" };
    const assets = files.map(name => ({ name, browser_download_url: name }));
    runInNewContext(script, {
      document: {
        querySelectorAll: selector => selector === "[data-installer]" ? [link] : [],
        querySelector: () => null,
      },
      window: {},
      fetch: async () => ({ ok: true, json: async () => ({ tag_name: "v1.0.0", assets }) }),
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(link.href, expected);
  }
});
