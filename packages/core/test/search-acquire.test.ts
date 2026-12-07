import { describe, expect, it } from "vitest";
import {
  HttpPageFetcher,
  MemoryPageBank,
  R2PageBank,
  clearSitemapCache,
  extractDocumentFromHtml,
  fetchDomainSitemapUrls,
  readBoundedText,
  scoreSitemapUrl,
  type R2BucketLike,
} from "../src/acquire/index.js";
import {
  SearchRouter,
  detectChallengeSignals,
  isDecoySerp,
  parseBingHtml,
  parseBingNewsRss,
  parseDdgLiteHtml,
  parseGoogleNewsRss,
  parseYahooOrAolHtml,
  runEngineQuery,
  unwrapBingNewsUrl,
  unwrapBingUrl,
} from "../src/search/index.js";

describe("Search parsers, fail-closed guards, multi-relay router, Page Bank, and sitemap", () => {
  it("unwraps Bing ck/a base64 redirect URLs cleanly", () => {
    const target = "https://apexmechanical.example/services";
    const b64 = Buffer.from(target, "utf8").toString("base64url");
    const wrapped = `https://www.bing.com/ck/a?!&&p=abc&u=a1${b64}&ntb=1`;
    expect(unwrapBingUrl(wrapped)).toBe(target);
  });

  it("parses Bing, Yahoo/AOL, DDG HTML, DDG Lite, Bing News RSS, and Google News RSS", () => {
    const bingHtml = `
      <ul>
        <li class="b_algo">
          <h2><a href="https://apexhvac.example/about">Apex Commercial HVAC</a></h2>
          <div class="b_caption"><p>Serving Ohio with 18 commercial service trucks.</p></div>
        </li>
      </ul>`;
    const bingHits = parseBingHtml(bingHtml);
    expect(bingHits).toHaveLength(1);
    expect(bingHits[0]?.url).toBe("https://apexhvac.example/about");

    const yahooHtml = `
      <div class="dd algo algo-sr">
        <h3><a aria-label="Midwest Cooling" href="https://r.search.yahoo.com/_ylt=1/RU=https%3a%2f%2fmidwestcooling.example%2f/RK=2/RS=abc">Midwest Cooling</a></h3>
        <div class="compText"><p class="lh-16">Commercial refrigeration and HVAC in Illinois.</p></div>
      </div>`;
    const yahooHits = parseYahooOrAolHtml(yahooHtml);
    expect(yahooHits).toHaveLength(1);
    expect(yahooHits[0]?.url).toBe("https://midwestcooling.example/");

    const ddgHtml = `
      <div class="result results_links">
        <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnorthstarmech.example%2Fteam">Northstar Mechanical Team</a>
        <a class="result__snippet">Meet our commercial operations leadership.</a>
      </div>`;
    const ddgHits = parseDdgLiteHtml(ddgHtml);
    expect(ddgHits).toHaveLength(1);
    expect(ddgHits[0]?.url).toBe("https://northstarmech.example/team");

    const ddgLiteTable = `<table><tr><td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Facmecloud.example%2Fleadership" class="result-link">AcmeCloud Leadership</a></td></tr><tr><td class="result-snippet">Meet the executive team at AcmeCloud Systems.</td></tr></table>`;
    const ddgLiteHits = parseDdgLiteHtml(ddgLiteTable);
    expect(ddgLiteHits).toHaveLength(1);
    expect(ddgLiteHits[0]?.url).toBe("https://acmecloud.example/leadership");

    expect(
      unwrapBingNewsUrl(
        "https://www.bing.com/news/apiclick.aspx?ref=FexRss&aid=&tid=abc&url=https%3a%2f%2fnewswire.example%2f2026%2frelease&c=1",
      ),
    ).toBe("https://newswire.example/2026/release");

    const bingRss = `<?xml version="1.0" encoding="utf-8"?><rss><channel><item><title>AcmeCloud Raises $50M Series B</title><link>https://www.bing.com/news/apiclick.aspx?ref=FexRss&amp;url=https%3A%2F%2Fpress.example%2Facme-series-b</link><description>Workflow vendor AcmeCloud announced a $50M round.</description></item></channel></rss>`;
    const bnHits = parseBingNewsRss(bingRss);
    expect(bnHits).toHaveLength(1);
    expect(bnHits[0]?.url).toBe("https://press.example/acme-series-b");

    const googleRss = `<?xml version="1.0" encoding="UTF-8"?><rss><channel><item><title>AcmeCloud Names Jane Doe CEO - Wire</title><link>https://news.google.com/rss/articles/CBMiTest123</link><description><![CDATA[<a href="https://news.google.com/rss/articles/CBMiTest123">AcmeCloud Names Jane Doe CEO</a>]]></description><source url="https://wire.example">Wire</source></item></channel></rss>`;
    const gnHits = parseGoogleNewsRss(googleRss);
    expect(gnHits).toHaveLength(1);
    expect(gnHits[0]?.snippet).toContain("Wire");
  });

  it("fails closed on HTTP 200 CAPTCHA pages, decoy SERPs, and unmarked zero-result pages", async () => {
    const captchaFetch: typeof fetch = async () =>
      new Response(
        `<html><head><title>Captcha</title></head><body><div class="cf-turnstile">Verify you are human</div></body></html>`,
        { status: 200 },
      );

    const challengeOutcome = await runEngineQuery({
      query: "ohio hvac",
      engine: "bing",
      relayId: "test",
      fetchImpl: captchaFetch,
    });
    expect(challengeOutcome.kind).toBe("challenge");
    if (challengeOutcome.kind === "challenge") {
      expect(challengeOutcome.signals).toContain("cf_turnstile");
    }

    // Healthy Bing SERPs embed `"cf-turnstile-wrapper"` in JS config strings and must NOT trigger false challenges
    const healthyBingWithJsString = `
      <html>
        <head><title>acmecloud investor contact - Search</title></head>
        <body>
          <script>window.__allowlist = ["cf-turnstile-wrapper"];</script>
          <ul>
            <li class="b_algo">
              <h2><a href="https://ir.acmecloud.example/contact/">AcmeCloud Investor Contact</a></h2>
              <div class="b_caption"><p>Investor Relations contact page for AcmeCloud.</p></div>
            </li>
          </ul>
        </body>
      </html>`;
    const healthyBingRes = await runEngineQuery({
      query: "AcmeCloud investor contact",
      engine: "bing",
      relayId: "test",
      fetchImpl: async () => new Response(healthyBingWithJsString, { status: 200 }),
    });
    expect(healthyBingRes.kind).toBe("ok");

    const unmarkedEmptyFetch: typeof fetch = async () =>
      new Response(`<html><body><div>Layout changed completely</div></body></html>`, {
        status: 200,
      });
    const emptyOutcome = await runEngineQuery({
      query: "ohio hvac",
      engine: "bing",
      relayId: "test",
      fetchImpl: unmarkedEmptyFetch,
    });
    expect(emptyOutcome.kind).toBe("unverified_empty");

    const explicitEmptyFetch: typeof fetch = async () =>
      new Response(`<html><body><li class="b_no">There are no results for xyz123</li></body></html>`, {
        status: 200,
      });
    const cleanEmpty = await runEngineQuery({
      query: "xyz123",
      engine: "bing",
      relayId: "test",
      fetchImpl: explicitEmptyFetch,
    });
    expect(cleanEmpty.kind).toBe("ok");
    if (cleanEmpty.kind === "ok") {
      expect(cleanEmpty.verifiedEmpty).toBe(true);
      expect(cleanEmpty.results).toHaveLength(0);
    }

    // Decoy SERP detection (first-word dictionary decoy, ignored site: operator, @domain decoy)
    expect(
      isDecoySerp("commercial HVAC contractors Ohio", [
        { title: "COMMERCIAL Definition - Dictionary", url: "https://dict.example/commercial", snippet: "Occupied with commerce." },
        { title: "TV Commercials Directory", url: "https://ads.example/commercial", snippet: "Watch TV commercial spots." },
      ]),
    ).toBe(true);
    expect(
      isDecoySerp("site:acmecloud.example leadership", [
        { title: "Traits of a Good Leader", url: "https://blog.example/leadership", snippet: "Leadership advice." },
      ]),
    ).toBe(true);
    expect(
      isDecoySerp('"@acmecloud.example"', [
        { title: "At sign - Encyclopedia", url: "https://wiki.example/At_sign", snippet: "The at sign (@) is a symbol." },
      ]),
    ).toBe(true);
    expect(
      isDecoySerp("commercial HVAC contractors Ohio", [
        { title: "Commercial HVAC Contractors in Cleveland Ohio", url: "https://neohvac.example/commercial-hvac", snippet: "Commercial HVAC service across Ohio." },
      ]),
    ).toBe(false);
  });

  it("routes around degraded relays, coalesces in-flight queries, and caches repeated queries", async () => {
    let callsToRelay1 = 0;
    let callsToRelay2 = 0;

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("relay-iad")) {
        callsToRelay1 += 1;
        return new Response("rate limited", { status: 429 });
      }
      callsToRelay2 += 1;
      await new Promise((r) => setTimeout(r, 15));
      return Response.json({
        ok: true,
        relayId: "vercel-sfo1",
        engineUsed: "yahoo",
        verifiedEmpty: false,
        results: [
          {
            title: "Apex Mechanical",
            url: "https://apexmechanical.example",
            snippet: "Commercial HVAC",
          },
        ],
        attempts: [],
      });
    };

    const router = new SearchRouter({
      relayUrls: ["https://relay-iad.example/api/search", "https://relay-sfo.example/api/search"],
      relaySecret: "secret-123",
      allowDirectFallback: false,
      fetchImpl: mockFetch,
    });

    // Two concurrent identical queries share one in-flight relay request
    const [first, coalesced] = await Promise.all([
      router.search("Apex Mechanical Ohio"),
      router.search("  apex mechanical   ohio "),
    ]);
    expect(first.ok).toBe(true);
    expect(first.relayId).toBe("vercel-sfo1");
    expect(coalesced.fromCache).toBe(true);
    expect(callsToRelay1).toBe(1);
    expect(callsToRelay2).toBe(1);

    // Subsequent distinct query skips degraded relay-iad immediately
    const third = await router.search("Buckeye Plumbing Ohio");
    expect(third.ok).toBe(true);
    expect(callsToRelay1).toBe(1);
    expect(callsToRelay2).toBe(2);
  });

  it("extracts Markdown + JSON-LD, upgrades JS shells, caches in R2PageBank, and enforces streaming & SSRF guards", async () => {
    const jsShellHtml = `<html><head><title>SPA App</title></head><body><div id="root"></div><script>window.__NEXT_DATA__={}</script></body></html>`;
    const renderedHtml = `
      <html>
        <head>
          <title>Apex HVAC</title>
          <script type="application/ld+json">
            {
              "@context": "https://schema.org",
              "@type": "Organization",
              "name": "Apex HVAC",
              "address": { "@type": "PostalAddress", "addressLocality": "Columbus", "addressRegion": "OH" },
              "founder": { "@type": "Person", "name": "Elena Vance", "jobTitle": "Chief Executive Officer", "email": "elena@apexhvac.example" }
            }
          </script>
        </head>
        <body>
          <nav><a href="/team">Team</a><p>Mega Menu Bloat</p></nav>
          <main>
            <h1>Apex Commercial HVAC</h1>
            <p>We serve 4 locations across Ohio using dispatch software.</p>
            <p>We operate 28 commercial service trucks.</p>
            <p>24/7 emergency response for industrial facilities.</p>
          </main>
        </body>
      </html>`;

    expect(extractDocumentFromHtml(jsShellHtml, "https://apexhvac.example").looksLikeJsShell).toBe(true);

    const store = new Map<string, string>();
    const fakeBucket: R2BucketLike = {
      async get(key) {
        const val = store.get(key);
        return val === undefined ? null : { text: async () => val };
      },
      async put(key, value) {
        store.set(key, value);
      },
      async head(key) {
        return store.has(key) ? { key } : null;
      },
    };

    let httpCalls = 0;
    let renderCalls = 0;
    const r2Bank = new R2PageBank(fakeBucket);
    const fetcher = new HttpPageFetcher({
      pageBank: r2Bank,
      minHostDelayMs: 0,
      fetchImpl: async () => {
        httpCalls += 1;
        return new Response(jsShellHtml, {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      },
      browserRender: {
        async renderHtml() {
          renderCalls += 1;
          return { html: renderedHtml, statusCode: 200 };
        },
      },
    });

    const res1 = await fetcher.fetchPage("https://apexhvac.example/?utm_source=test", {
      targetDomain: "apexhvac.example",
      allowBrowserFallback: true,
    });
    expect(res1.kind).toBe("ok");
    if (res1.kind === "ok") {
      expect(res1.fromBank).toBe(false);
      expect(res1.page.fetchMethod).toBe("browser_render");
      expect(res1.page.sourceKind).toBe("official");
      expect(res1.page.markdown).toContain("Elena Vance, Chief Executive Officer");
      expect(res1.page.markdown).toContain("Apex HVAC is headquartered in Columbus, OH.");
      expect(res1.page.markdown).not.toContain("Mega Menu Bloat");
      expect(res1.page.discoveredLinks).toContain("https://apexhvac.example/team");
    }

    // Stored under content-addressed `pages/<sha256>.json` key
    const keys = [...store.keys()];
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^pages\/[a-f0-9]{64}\.json$/);

    // Second call hits R2PageBank with zero upstream HTTP fetches
    const res2 = await fetcher.fetchPage("https://apexhvac.example/");
    expect(res2.kind).toBe("ok");
    if (res2.kind === "ok") {
      expect(res2.fromBank).toBe(true);
    }
    expect(httpCalls).toBe(1);
    expect(renderCalls).toBe(1);

    // Re-read from a fresh R2PageBank instance with cold in-memory cache
    const coldR2Bank = new R2PageBank(fakeBucket);
    expect(await coldR2Bank.has("https://apexhvac.example/")).toBe(true);
    const persisted = await coldR2Bank.get("https://apexhvac.example/");
    expect(persisted?.markdown).toContain("28 commercial service trucks");

    // 600 KB streaming truncation proof
    const bigRes = new Response("A".repeat(10_000), { status: 200 });
    const capped = await readBoundedText(bigRes, 512);
    expect(capped.length).toBe(512);

    // Trailing-slash 301 redirect resolves without looping, SSRF redirect blocked
    const redirectFetcher = new HttpPageFetcher({
      pageBank: new MemoryPageBank(),
      minHostDelayMs: 0,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url === "https://trailing.example/team") {
          return new Response(null, { status: 301, headers: { location: "/team/" } });
        }
        if (url === "https://evil.example/bounce") {
          return new Response(null, { status: 302, headers: { location: "http://10.0.0.5/internal" } });
        }
        return new Response("<html><head><title>Team</title></head><body><p>Jane Doe, CEO</p></body></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      },
    });
    expect((await redirectFetcher.fetchPage("https://trailing.example/team")).kind).toBe("ok");
    expect((await redirectFetcher.fetchPage("https://evil.example/bounce")).kind).toBe("blocked");

    // Distinguishes footer reCAPTCHA on rich content pages from thin CAPTCHA gates
    const richBody = Array.from({ length: 40 }, (_, i) => `<p>Enterprise operations platform capability ${i} built for logistics teams.</p>`).join("");
    const richFetcher = new HttpPageFetcher({
      pageBank: new MemoryPageBank(),
      minHostDelayMs: 0,
      fetchImpl: async () =>
        new Response(
          `<html><head><title>Acme</title></head><body>${richBody}<script src="https://www.google.com/recaptcha/api.js"></script></body></html>`,
          { status: 200, headers: { "content-type": "text/html" } },
        ),
    });
    const thinGateFetcher = new HttpPageFetcher({
      pageBank: new MemoryPageBank(),
      minHostDelayMs: 0,
      fetchImpl: async () =>
        new Response(
          `<html><head><title>Verify</title></head><body><div class="g-recaptcha">Complete check</div></body></html>`,
          { status: 200, headers: { "content-type": "text/html" } },
        ),
    });
    expect((await richFetcher.fetchPage("https://acme.example/")).kind).toBe("ok");
    expect((await thinGateFetcher.fetchPage("https://gated.example/")).kind).toBe("blocked");
    expect(detectChallengeSignals("<html><title>Just a moment...</title></html>")).toContain("captcha_title");
  });

  it("fetches bounded sitemaps and ranks high-signal paths above blog or legal pages", async () => {
    clearSitemapCache();
    expect(scoreSitemapUrl("https://acme.example/leadership")).toBeGreaterThan(
      scoreSitemapUrl("https://acme.example/blog/2026-update"),
    );
    expect(scoreSitemapUrl("https://acme.example/privacy")).toBeLessThan(0);

    const urls = await fetchDomainSitemapUrls("acme.example", {
      skipCache: true,
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.endsWith("/sitemap.xml")) {
          return new Response(
            `<sitemapindex>
              <sitemap><loc>https://acme.example/blog-sitemap.xml</loc></sitemap>
              <sitemap><loc>https://acme.example/page-sitemap.xml</loc></sitemap>
            </sitemapindex>`,
            { status: 200 },
          );
        }
        if (u.endsWith("/page-sitemap.xml")) {
          return new Response(
            `<urlset>
              <url><loc>https://acme.example/about</loc></url>
              <url><loc>https://acme.example/leadership</loc></url>
              <url><loc>https://acme.example/privacy</loc></url>
              <url><loc>https://other-domain.example/leak</loc></url>
            </urlset>`,
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });

    expect(urls).toContain("https://acme.example/about");
    expect(urls).toContain("https://acme.example/leadership");
    expect(urls).not.toContain("https://acme.example/privacy");
    expect(urls).not.toContain("https://other-domain.example/leak");
  });
});
