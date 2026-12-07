import type { FieldSpec, SearchEngineName } from "../contracts/index.js";

export interface FrozenSerpResponse {
  readonly engine: SearchEngineName;
  readonly queryIncludes: string;
  readonly status: number;
  readonly body: string;
}

export interface FrozenHttpResponse {
  readonly status: number;
  readonly body: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface FrozenFetchPlanItem {
  readonly url: string;
  readonly allowBrowserFallback?: boolean;
  readonly expectBlocked?: boolean;
}

export interface FrozenCandidateClaim {
  readonly spec: FieldSpec;
  readonly rawValue: unknown;
  readonly quote: string;
  readonly sourceUrl: string;
  readonly expectStatus: "verified" | "not_found";
  readonly expectedReason?: string;
}

export interface FrozenCassette {
  readonly id: string;
  readonly entityName: string;
  readonly targetDomain: string;
  readonly preferredEngine?: SearchEngineName;
  readonly queries: readonly string[];
  readonly serpResponses: readonly FrozenSerpResponse[];
  readonly fetchPlan: readonly FrozenFetchPlanItem[];
  readonly htmlByUrl: Readonly<Record<string, FrozenHttpResponse>>;
  readonly renderedHtmlByUrl?: Readonly<Record<string, string>>;
  readonly candidates: readonly FrozenCandidateClaim[];
  readonly expected: {
    readonly minVerifiedFields: number;
    readonly expectedRejected: number;
    readonly expectedBlockedFetches: number;
  };
}

/**
 * Deterministic synthetic `.example` frozen-SERP and frozen-page cassette pack (<1s runtime, 0 network).
 * Exercises challenge failover, decoy SERP rejection, query deduplication, SSRF redirect blocking,
 * JS-shell browser fallback, R2 Page Bank deduplication, and 0ms verbatim quote + number verification.
 */
export const FROZEN_CASSETTES_V1: readonly FrozenCassette[] = [
  {
    id: "regional_hvac_cassette",
    entityName: "Apex Mechanical",
    targetDomain: "apexmechanical.example",
    preferredEngine: "bing",
    queries: [
      "Apex Mechanical Ohio commercial HVAC",
      "  apex mechanical   ohio commercial hvac ",
    ],
    serpResponses: [
      {
        engine: "bing",
        queryIncludes: "apex mechanical",
        status: 200,
        body: `<html><head><title>Captcha</title></head><body><div class="cf-turnstile">Verify you are human</div></body></html>`,
      },
      {
        engine: "ddg_html",
        queryIncludes: "apex mechanical",
        status: 200,
        body: `
          <div class="result results_links">
            <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fapexmechanical.example%2Fabout">Apex Mechanical | Commercial HVAC in Ohio</a>
            <a class="result__snippet">Independently owned commercial HVAC contractor headquartered in Columbus, OH.</a>
          </div>`,
      },
    ],
    fetchPlan: [
      { url: "https://apexmechanical.example/about?utm_source=replay&gclid=123" },
      { url: "https://apexmechanical.example/about" },
      { url: "https://directory.example/other-shop" },
    ],
    htmlByUrl: {
      "https://apexmechanical.example/about?utm_source=replay&gclid=123": {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
        body: `
          <html>
            <head><title>About Apex Mechanical</title></head>
            <body>
              <h1>Apex Mechanical</h1>
              <p>Independently owned commercial HVAC contractor headquartered in Columbus, OH.</p>
              <p>Founded in 2004, we operate 4 regional locations and 26 commercial service trucks.</p>
              <a href="/team">Leadership</a>
            </body>
          </html>`,
      },
      "https://directory.example/other-shop": {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
        body: `
          <html>
            <head><title>Zenith Plumbing - Seattle Directory</title></head>
            <body>
              <h1>Zenith Plumbing</h1>
              <p>Zenith Plumbing operates 12 residential vans in Seattle, WA.</p>
            </body>
          </html>`,
      },
    },
    candidates: [
      {
        spec: {
          key: "hq_city",
          label: "HQ City",
          description: "Headquarters city and state",
          kind: "text",
          required: true,
          isYearInteger: false,
        },
        rawValue: "Columbus, OH",
        quote: "Independently owned commercial HVAC contractor headquartered in Columbus, OH.",
        sourceUrl: "https://apexmechanical.example/about",
        expectStatus: "verified",
      },
      {
        spec: {
          key: "location_count",
          label: "Locations",
          description: "Regional branch locations",
          kind: "number",
          required: true,
          isYearInteger: false,
        },
        rawValue: 4,
        quote: "Founded in 2004, we operate 4 regional locations and 26 commercial service trucks.",
        sourceUrl: "https://apexmechanical.example/about",
        expectStatus: "verified",
      },
      {
        spec: {
          key: "year_founded",
          label: "Year Founded",
          description: "Founding year",
          kind: "number",
          required: false,
          isYearInteger: true,
        },
        rawValue: 2004,
        quote: "Founded in 2004, we operate 4 regional locations and 26 commercial service trucks.",
        sourceUrl: "https://apexmechanical.example/about",
        expectStatus: "verified",
      },
      {
        // Adversarial hallucinated number paired with a REAL verbatim quote
        spec: {
          key: "fleet_size",
          label: "Fleet Size",
          description: "Number of commercial trucks",
          kind: "number",
          required: false,
          isYearInteger: false,
        },
        rawValue: 180,
        quote: "Founded in 2004, we operate 4 regional locations and 26 commercial service trucks.",
        sourceUrl: "https://apexmechanical.example/about",
        expectStatus: "not_found",
        expectedReason: "numeric_value_not_grounded_in_quote",
      },
      {
        // Adversarial wrong-entity third-party page
        spec: {
          key: "homonym_fleet",
          label: "Homonym Fleet",
          description: "Wrong company fleet count",
          kind: "number",
          required: false,
          isYearInteger: false,
        },
        rawValue: 12,
        quote: "Zenith Plumbing operates 12 residential vans in Seattle, WA.",
        sourceUrl: "https://directory.example/other-shop",
        expectStatus: "not_found",
        expectedReason: "entity_mismatch_on_third_party_page",
      },
    ],
    expected: {
      minVerifiedFields: 3,
      expectedRejected: 2,
      expectedBlockedFetches: 0,
    },
  },
  {
    id: "clinical_group_cassette",
    entityName: "Lonestar Ortho Group",
    targetDomain: "lonestarortho.example",
    preferredEngine: "ddg_html",
    queries: [
      "Lonestar Ortho Group Texas clinics",
      "lonestar ortho group texas clinics",
    ],
    serpResponses: [
      {
        engine: "ddg_html",
        queryIncludes: "lonestar ortho",
        status: 200,
        body: `
          <div class="result results_links">
            <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Flonestarortho.example%2F">Lonestar Ortho Group</a>
            <a class="result__snippet">Independent orthodontic group operating five clinics across Central Texas.</a>
          </div>`,
      },
    ],
    fetchPlan: [
      { url: "https://lonestarortho.example/", allowBrowserFallback: true },
      { url: "https://lonestarortho.example/?fbclid=xyz999", allowBrowserFallback: true },
      { url: "https://redirect-trap.example/go", expectBlocked: true },
    ],
    htmlByUrl: {
      "https://lonestarortho.example/": {
        status: 200,
        headers: { "content-type": "text/html" },
        body: `<!DOCTYPE html><html><head><title>Lonestar Ortho</title></head><body><div id="root"></div><script>window.__NEXT_DATA__={}</script></body></html>`,
      },
      "https://redirect-trap.example/go": {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data/" },
        body: "",
      },
    },
    renderedHtmlByUrl: {
      "https://lonestarortho.example/": `
        <html>
          <head>
            <title>Lonestar Ortho Group</title>
            <script type="application/ld+json">
              {
                "@context": "https://schema.org",
                "@type": "Organization",
                "name": "Lonestar Ortho Group",
                "address": { "@type": "PostalAddress", "addressLocality": "Austin", "addressRegion": "TX" }
              }
            </script>
          </head>
          <body>
            <h1>Lonestar Ortho Group</h1>
            <p>Independent orthodontic group serving families across Central Texas since 2012.</p>
            <p>We operate 5 clinics with digital imaging and same-day orthodontic consultations.</p>
          </body>
        </html>`,
    },
    candidates: [
      {
        spec: {
          key: "clinic_count",
          label: "Clinics",
          description: "Number of clinics operated",
          kind: "number",
          required: true,
          isYearInteger: false,
        },
        rawValue: 5,
        quote: "We operate 5 clinics with digital imaging and same-day orthodontic consultations.",
        sourceUrl: "https://lonestarortho.example/",
        expectStatus: "verified",
      },
      {
        // Multi-segment ellipsis quote: both >=4-word segments exist verbatim
        spec: {
          key: "hq_location",
          label: "HQ Location",
          description: "Headquarters city and state",
          kind: "text",
          required: true,
          isYearInteger: false,
        },
        rawValue: "Austin, TX",
        quote: "Independent orthodontic group serving families across Central Texas ... Lonestar Ortho Group is headquartered in Austin, TX.",
        sourceUrl: "https://lonestarortho.example/",
        expectStatus: "verified",
      },
      {
        // Adversarial fabricated quote not in page bytes
        spec: {
          key: "practice_software",
          label: "Practice Software",
          description: "Dental software stack",
          kind: "text",
          required: false,
          isYearInteger: false,
        },
        rawValue: "CloudDent Pro",
        quote: "Lonestar Ortho Group migrated all clinics to CloudDent Pro in 2025.",
        sourceUrl: "https://lonestarortho.example/",
        expectStatus: "not_found",
        expectedReason: "quote_not_found_in_source_bytes",
      },
    ],
    expected: {
      minVerifiedFields: 2,
      expectedRejected: 1,
      expectedBlockedFetches: 1,
    },
  },
  {
    id: "cold_chain_cassette",
    entityName: "Glacier Line Logistics",
    targetDomain: "glacierline.example",
    preferredEngine: "bing",
    queries: [
      "refrigerated trucking carriers Wisconsin",
      "refrigerated   trucking carriers   wisconsin",
    ],
    serpResponses: [
      {
        // Bing decoy SERP: returns only dictionary/first-word results with zero tail-token overlap
        engine: "bing",
        queryIncludes: "refrigerated trucking",
        status: 200,
        body: `
          <ul>
            <li class="b_algo">
              <h2><a href="https://dictionary.example/refrigerated">REFRIGERATED Definition &amp; Meaning</a></h2>
              <div class="b_caption"><p>The meaning of REFRIGERATED is kept cold to preserve food.</p></div>
            </li>
            <li class="b_algo">
              <h2><a href="https://appliances.example/refrigerated">Shop Refrigerated Mini Fridges</a></h2>
              <div class="b_caption"><p>Browse home refrigerated appliances on sale.</p></div>
            </li>
          </ul>`,
      },
      {
        engine: "ddg_html",
        queryIncludes: "refrigerated trucking",
        status: 503,
        body: "temporarily unavailable",
      },
      {
        engine: "ddg",
        queryIncludes: "refrigerated trucking",
        status: 503,
        body: "temporarily unavailable",
      },
      {
        engine: "yahoo",
        queryIncludes: "refrigerated trucking",
        status: 200,
        body: `
          <div class="dd algo algo-sr">
            <h3><a aria-label="Glacier Line Logistics" href="https://r.search.yahoo.com/RU=https%3A%2F%2Fglacierline.example%2F/RK=2">Glacier Line Logistics</a></h3>
            <div class="compText"><p>Asset-based refrigerated trucking carrier in Milwaukee, Wisconsin.</p></div>
          </div>`,
      },
    ],
    fetchPlan: [
      { url: "https://glacierline.example/" },
      { url: "https://glacierline.example/?utm_campaign=coldchain" },
    ],
    htmlByUrl: {
      "https://glacierline.example/": {
        status: 200,
        headers: { "content-type": "text/html" },
        body: `
          <html>
            <head><title>Glacier Line Logistics</title></head>
            <body>
              <h1>Glacier Line Logistics</h1>
              <p>Asset-based refrigerated carrier headquartered in Milwaukee, WI.</p>
              <p>Our fleet includes 42 temperature-controlled trucks running real-time telematics.</p>
            </body>
          </html>`,
      },
    },
    candidates: [
      {
        spec: {
          key: "carrier_model",
          label: "Carrier Model",
          description: "Asset-based carrier vs broker",
          kind: "enum",
          options: ["Asset-Based", "Brokerage"],
          required: true,
          isYearInteger: false,
        },
        rawValue: "asset-based",
        quote: "Asset-based refrigerated carrier headquartered in Milwaukee, WI.",
        sourceUrl: "https://glacierline.example/",
        expectStatus: "verified",
      },
      {
        spec: {
          key: "power_units",
          label: "Power Units",
          description: "Refrigerated trucks operated",
          kind: "number",
          required: true,
          isYearInteger: false,
        },
        rawValue: 42,
        quote: "Our fleet includes 42 temperature-controlled trucks running real-time telematics.",
        sourceUrl: "https://glacierline.example/",
        expectStatus: "verified",
      },
      {
        // Adversarial invalid enum option
        spec: {
          key: "carrier_model",
          label: "Carrier Model",
          description: "Asset-based carrier vs broker",
          kind: "enum",
          options: ["Asset-Based", "Brokerage"],
          required: true,
          isYearInteger: false,
        },
        rawValue: "Rail Freight",
        quote: "Asset-based refrigerated carrier headquartered in Milwaukee, WI.",
        sourceUrl: "https://glacierline.example/",
        expectStatus: "not_found",
        expectedReason: "value_failed_schema_coercion",
      },
    ],
    expected: {
      minVerifiedFields: 2,
      expectedRejected: 1,
      expectedBlockedFetches: 0,
    },
  },
];
