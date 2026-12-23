// Builds the GitHub Pages site into dist/site/: the landing page, privacy and terms in English at the root
// and in Traditional Chinese under zh-TW/, and the zero-backend demo (scripts/build-demo.mjs) under demo/.
//   site/layout.html          the shell around every page (head, header, footer)
//   site/index.html           the landing page, one template for both languages; the texts are in site/copy.mjs
//   site/privacy.html, terms.html, zh-TW/*.html   the legal texts, one file per language
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { home, shell } from "../site/copy.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SITE = join(ROOT, "site");
const OUT = join(ROOT, "dist/site");
const BASE = "https://kevinchu1110.github.io/driftnet/";
const REPO = "https://github.com/KevinChu1110/driftnet";
const read = (f) => readFileSync(join(SITE, f), "utf8");

execFileSync(process.execPath, [join(ROOT, "scripts/build-demo.mjs")], { stdio: "inherit" });

rmSync(OUT, { recursive: true, force: true });
mkdirSync(join(OUT, "assets"), { recursive: true });
mkdirSync(join(OUT, "zh-TW"));

const css = read("site.css");
writeFileSync(join(OUT, "site.css"), css);
cpSync(join(SITE, "assets"), join(OUT, "assets"), { recursive: true });
// Only what the landing page shows.
cpSync(join(ROOT, "assets/logo.svg"), join(OUT, "assets/logo.svg"));
for (const f of ["screenshot", "cards", "card-modal", "map", "split", "extension"]) {
  for (const lang of ["en", "zh-TW"]) cpSync(join(ROOT, `assets/${f}-${lang}.jpg`), join(OUT, `assets/${f}-${lang}.jpg`));
}
// og-*.jpg in site/assets is the opening scene, photographed at 1200x630 without the menu and the buttons.
// og.jpg is the preview picture of links shared before the site had one of its own.
cpSync(join(ROOT, "assets/screenshot-en.jpg"), join(OUT, "assets/og.jpg"));
cpSync(join(ROOT, "dist/demo"), join(OUT, "demo"), { recursive: true });
writeFileSync(join(OUT, ".nojekyll"), "");

/** Replace every {{key}}; an unknown key is an error, not an empty space on the page. */
const fill = (html, values) => {
  for (let pass = 0; html.includes("{{"); pass++) {
    if (pass > 3) throw new Error("template values refer to each other in a circle");
    html = html.replace(/\{\{(\w+)\}\}/g, (_, key) => {
      if (values[key] === undefined) throw new Error(`no text for {{${key}}}`);
      return values[key];
    });
  }
  return html;
};

const LANGS = {
  en: { dir: "", root: "", htmlLang: "en", ogLocale: "en_US", ogLocaleOther: "zh_TW", otherDir: "zh-TW/", otherLang: "zh-Hant-TW", otherName: "繁體中文" },
  "zh-TW": { dir: "zh-TW/", root: "../", htmlLang: "zh-Hant-TW", ogLocale: "zh_TW", ogLocaleOther: "en_US", otherDir: "../", otherLang: "en", otherName: "English" },
};

const hot = (view, style = "") => `<label class="hot hot-${view}" for="view-${view}" aria-hidden="true"${style}></label>`;
const SNIPPETS = {
  iconLink:
    '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M10 14a4.2 4.2 0 0 0 6 0l3-3a4.24 4.24 0 0 0-6-6l-1.2 1.2M14 10a4.2 4.2 0 0 0-6 0l-3 3a4.24 4.24 0 0 0 6 6l1.2-1.2"/></svg>',
  iconCheck: '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
  // One long swell, wider than any screen, and the water under it.
  waves: `<svg class="waves" viewBox="0 0 2800 1100" aria-hidden="true"><path class="deep" d="M0 40q35 -44 70 0${"t70 0".repeat(39)}V1100H0Z"/><path class="surface" d="M0 40q35 -44 70 0${"t70 0".repeat(39)}"/></svg>`,
  hotSidebar: hot("all") + hot("map") + hot("split"),
  hotCard: hot("card"),
  hotClose: '<label class="hot hot-close" for="view-all" aria-hidden="true"></label>',
  chromeStore: "https://chromewebstore.google.com/detail/driftnet/inmlinbodfopmanbllkkjcgheelacddm",
  cssHash: createHash("sha256").update(css).digest("hex").slice(0, 8),
};

/** What the landing page is about, for search engines. Both types: codeRepository belongs to the source code one. */
const jsonLd = (lang, url) =>
  JSON.stringify({
    "@context": "https://schema.org",
    "@type": ["SoftwareApplication", "SoftwareSourceCode"],
    "@id": `${BASE}#software`,
    name: "driftnet",
    description: home[lang].description,
    url,
    image: `${BASE}assets/screenshot-${lang}.jpg`,
    applicationCategory: "UtilitiesApplication",
    operatingSystem: "macOS, Windows, Linux",
    softwareRequirements: "Desktop app: none. npx driftnet: Node.js 22.19 or newer",
    isAccessibleForFree: true,
    offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
    license: "https://opensource.org/licenses/MIT",
    codeRepository: REPO,
    programmingLanguage: "TypeScript",
    downloadUrl: [`${REPO}/releases/latest`, "https://www.npmjs.com/package/driftnet"],
    author: { "@type": "Person", name: "Kevin Chu", url: "https://github.com/KevinChu1110" },
  });

const PAGES = ["", "privacy.html", "terms.html"];
for (const [lang, l] of Object.entries(LANGS)) {
  for (const page of PAGES) {
    const url = BASE + l.dir + page;
    const body = read(page ? l.dir + page : "index.html");
    const meta = page ? Object.fromEntries([...body.matchAll(/^<!-- (title|description): (.*) -->$/gm)].map((m) => [m[1], m[2]])) : home[lang];
    const html = fill(read("layout.html"), {
      ...SNIPPETS,
      ...l,
      ...shell[lang],
      ...meta,
      lang,
      url,
      urlEn: BASE + page,
      urlZh: `${BASE}zh-TW/${page}`,
      otherPage: l.otherDir + page || "./",
      ogImage: `${BASE}assets/og-${lang}.jpg`,
      bodyClass: page ? "text" : "home",
      head: page ? "" : `<script type="application/ld+json">${jsonLd(lang, url)}</script>\n`,
      body: body.replace(/^<!-- (title|description): .* -->\n/gm, ""),
    });
    writeFileSync(join(OUT, l.dir, page || "index.html"), html);
  }
}

const entry = (page) =>
  Object.values(LANGS)
    .map(
      ({ dir }) => `  <url>
    <loc>${BASE}${dir}${page}</loc>
    <xhtml:link rel="alternate" hreflang="en" href="${BASE}${page}"/>
    <xhtml:link rel="alternate" hreflang="zh-Hant-TW" href="${BASE}zh-TW/${page}"/>
    <xhtml:link rel="alternate" hreflang="x-default" href="${BASE}${page}"/>
  </url>`,
    )
    .join("\n");
writeFileSync(
  join(OUT, "sitemap.xml"),
  `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
${PAGES.map(entry).join("\n")}
  <url>
    <loc>${BASE}demo/</loc>
  </url>
</urlset>
`,
);
writeFileSync(
  join(OUT, "robots.txt"),
  `# Only informative. Crawlers read robots.txt at the root of a host (kevinchu1110.github.io/robots.txt), not under
# a project path like /driftnet/. So the sitemap has to be submitted by hand, e.g. in Google Search Console.
User-agent: *
Allow: /

Sitemap: ${BASE}sitemap.xml
`,
);

// Every local link and picture must exist: a missing file is a 404 only visitors would notice.
for (const { dir } of Object.values(LANGS)) {
  for (const page of PAGES) {
    const file = join(dir, page || "index.html");
    const html = readFileSync(join(OUT, file), "utf8");
    for (const [, ref] of html.matchAll(/\s(?:href|src)="([^"]*)"/g)) {
      if (/^(https?:|mailto:|#)/.test(ref)) continue;
      const path = ref.replace(/[?#].*$/, "");
      const target = join(OUT, dir, path.endsWith("/") ? `${path}index.html` : path);
      if (path.startsWith("/") || !existsSync(target)) throw new Error(`${file}: ${ref} does not exist`);
    }
  }
}
console.log(`site → ${OUT} (landing page and legal texts in 2 languages + demo/)`);
