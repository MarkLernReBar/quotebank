import { describe, expect, it } from "vitest";
import type { EvidencePage, FieldSpec } from "../src/contracts/index.js";
import {
  buildVerifiedReceipt,
  coerceFieldValue,
  isPlaceholderQuote,
  verifyEntityMatchOnPage,
  verifyNumericValueInQuote,
  verifyQuoteAgainstPage,
} from "../src/verify/index.js";

const SAMPLE_PAGE: EvidencePage = {
  url: "https://apexmechanical.example/about",
  normalizedUrl: "https://apexmechanical.example/about",
  title: "About Apex Mechanical",
  markdown: [
    "# Apex Mechanical",
    "Apex Mechanical is a Commercial HVAC contractor serving Columbus, OH since 2004.",
    "We operate 4 regional locations, 26 commercial service trucks, and maintain 1,250 active contracts.",
    "In 2025 the company raised $50M in growth capital and opened its fifth training bay.",
  ].join("\n"),
  contentHash: "sha256_abcdef123456",
  fetchedAt: "2026-12-03T12:00:00.000Z",
  fetchMethod: "http",
  statusCode: 200,
  sourceKind: "official",
  discoveredLinks: [],
};

describe("0ms deterministic quote verifier (verifyQuoteAgainstPage + buildVerifiedReceipt)", () => {
  it("verifies exact substrings, multi-segment ellipsis quotes, and 75% contiguous token windows", () => {
    expect(
      verifyQuoteAgainstPage(
        "Apex Mechanical is a Commercial HVAC contractor serving Columbus, OH since 2004.",
        SAMPLE_PAGE,
      ),
    ).toBe(true);

    // Multi-segment ellipsis where EVERY >=4-word segment exists verbatim in page bytes
    expect(
      verifyQuoteAgainstPage(
        "Apex Mechanical is a Commercial HVAC contractor ... we operate 4 regional locations, 26 commercial service trucks",
        SAMPLE_PAGE,
      ),
    ).toBe(true);

    // Ellipsis fails if one >=4-word segment is fabricated
    expect(
      verifyQuoteAgainstPage(
        "Apex Mechanical is a Commercial HVAC contractor ... we operate 990 private jets worldwide",
        SAMPLE_PAGE,
      ),
    ).toBe(false);

    // 75% contiguous token window accepts minor trailing punctuation/truncation
    expect(
      verifyQuoteAgainstPage(
        "We operate 4 regional locations, 26 commercial service trucks, and maintain",
        SAMPLE_PAGE,
      ),
    ).toBe(true);

    // Rejects placeholder strings and fabricated text
    expect(isPlaceholderQuote("N/A")).toBe(true);
    expect(isPlaceholderQuote("not disclosed")).toBe(true);
    expect(verifyQuoteAgainstPage("Not specified", SAMPLE_PAGE)).toBe(false);
    expect(
      verifyQuoteAgainstPage("We operate 500 helicopters across Mars.", SAMPLE_PAGE),
    ).toBe(false);
  });

  it("rejects hallucinated numbers even when paired with a real verbatim quote", () => {
    const fleetSpec: FieldSpec = {
      key: "fleet_size",
      label: "Fleet Size",
      description: "Commercial service trucks",
      kind: "number",
      required: true,
      isYearInteger: false,
    };

    const realQuote =
      "We operate 4 regional locations, 26 commercial service trucks, and maintain 1,250 active contracts.";

    // Hallucinated number 260 paired with a real quote MUST be rejected
    const hallucinatedNumber = buildVerifiedReceipt({
      spec: fleetSpec,
      rawValue: 260,
      quote: realQuote,
      page: SAMPLE_PAGE,
      entityName: "Apex Mechanical",
      targetDomain: "apexmechanical.example",
      checkedUrls: [SAMPLE_PAGE.url],
    });
    expect(hallucinatedNumber.status).toBe("not_found");
    if (hallucinatedNumber.status === "not_found") {
      expect(hallucinatedNumber.reason).toBe("numeric_value_not_grounded_in_quote");
    }

    // Grounded number 26 passes
    const validNumber = buildVerifiedReceipt({
      spec: fleetSpec,
      rawValue: "26+",
      quote: realQuote,
      page: SAMPLE_PAGE,
      entityName: "Apex Mechanical",
      targetDomain: "apexmechanical.example",
      checkedUrls: [SAMPLE_PAGE.url],
    });
    expect(validNumber.status).toBe("verified");
    if (validNumber.status === "verified") {
      expect(validNumber.value).toBe(26);
    }

    // Comma-formatted integers, scaled shorthand ($50M), and English number words ("fifth") pass
    expect(verifyNumericValueInQuote(1250, realQuote)).toBe(true);
    expect(verifyNumericValueInQuote(50, "In 2025 the company raised $50M in growth capital")).toBe(true);
    expect(verifyNumericValueInQuote(50_000_000, "In 2025 the company raised $50M in growth capital")).toBe(true);
    expect(verifyNumericValueInQuote(5, "opened its fifth training bay")).toBe(true);
    expect(verifyNumericValueInQuote(55, "In 2025 the company raised $50M in growth capital")).toBe(false);
  });

  it("rejects mismatched quotes, wrong-entity third-party homonyms, invalid enums, and policy-vetoed sources", () => {
    const focusSpec: FieldSpec = {
      key: "service_focus",
      label: "Service Focus",
      description: "Primary market served",
      kind: "enum",
      options: ["Commercial", "Residential", "Industrial"],
      required: true,
      isYearInteger: false,
    };

    const fabricated = buildVerifiedReceipt({
      spec: focusSpec,
      rawValue: "Commercial",
      quote: "Apex Mechanical runs 500 aircraft hangars.",
      page: SAMPLE_PAGE,
      entityName: "Apex Mechanical",
      targetDomain: "apexmechanical.example",
      checkedUrls: [SAMPLE_PAGE.url],
    });
    expect(fabricated.status).toBe("not_found");
    if (fabricated.status === "not_found") {
      expect(fabricated.reason).toBe("quote_not_found_in_source_bytes");
    }

    const invalidOption = buildVerifiedReceipt({
      spec: focusSpec,
      rawValue: "Aerospace",
      quote: "Apex Mechanical is a Commercial HVAC contractor serving Columbus, OH since 2004.",
      page: SAMPLE_PAGE,
      entityName: "Apex Mechanical",
      targetDomain: "apexmechanical.example",
      checkedUrls: [SAMPLE_PAGE.url],
    });
    expect(invalidOption.status).toBe("not_found");
    if (invalidOption.status === "not_found") {
      expect(invalidOption.reason).toBe("value_failed_schema_coercion");
    }

    const wrongEntityThirdParty: EvidencePage = {
      ...SAMPLE_PAGE,
      url: "https://directory.example/other-company",
      normalizedUrl: "https://directory.example/other-company",
      title: "Zenith Plumbing - Seattle Commercial Directory",
      sourceKind: "third_party",
      markdown: "Zenith Plumbing is a Commercial contractor in Seattle.",
    };
    expect(
      verifyEntityMatchOnPage("Apex Mechanical", "apexmechanical.example", wrongEntityThirdParty),
    ).toBe(false);

    const homonymLeak = buildVerifiedReceipt({
      spec: focusSpec,
      rawValue: "Commercial",
      quote: "Zenith Plumbing is a Commercial contractor in Seattle.",
      page: wrongEntityThirdParty,
      entityName: "Apex Mechanical",
      targetDomain: "apexmechanical.example",
      checkedUrls: [wrongEntityThirdParty.url],
    });
    expect(homonymLeak.status).toBe("not_found");
    if (homonymLeak.status === "not_found") {
      expect(homonymLeak.reason).toBe("entity_mismatch_on_third_party_page");
    }

    // Optional generic policy hook can veto specific source/field pairings
    const policyVetoed = buildVerifiedReceipt({
      spec: focusSpec,
      rawValue: "commercial",
      quote: "Apex Mechanical is a Commercial HVAC contractor serving Columbus, OH since 2004.",
      page: { ...SAMPLE_PAGE, sourceKind: "registry" },
      entityName: "Apex Mechanical",
      targetDomain: "apexmechanical.example",
      checkedUrls: [SAMPLE_PAGE.url],
      policyCheck: ({ page }) =>
        page.sourceKind === "registry" ? "registry_source_disallowed_for_field" : null,
    });
    expect(policyVetoed.status).toBe("not_found");
    if (policyVetoed.status === "not_found") {
      expect(policyVetoed.reason).toBe("registry_source_disallowed_for_field");
    }

    // Valid normalized enum produces verified receipt with canonical option casing
    const valid = buildVerifiedReceipt({
      spec: focusSpec,
      rawValue: "commercial",
      quote: "Apex Mechanical is a Commercial HVAC contractor serving Columbus, OH since 2004.",
      page: SAMPLE_PAGE,
      entityName: "Apex Mechanical",
      targetDomain: "apexmechanical.example",
      checkedUrls: [SAMPLE_PAGE.url],
    });
    expect(valid.status).toBe("verified");
    if (valid.status === "verified") {
      expect(valid.value).toBe("Commercial");
      expect(valid.method).toBe("official_quote");
    }
  });

  it("coerces booleans, year integers, multi-enums, and rejects placeholder values", () => {
    expect(
      coerceFieldValue(
        { key: "is_open", label: "Open", description: "Open", kind: "boolean", required: false, isYearInteger: false },
        "yes",
      ),
    ).toBe(true);
    expect(
      coerceFieldValue(
        { key: "founded", label: "Founded", description: "Year", kind: "number", required: false, isYearInteger: true },
        "2004.2",
      ),
    ).toBe(2004);
    expect(
      coerceFieldValue(
        {
          key: "tags",
          label: "Tags",
          description: "Tags",
          kind: "multi_enum",
          options: ["HVAC", "Plumbing", "Electrical"],
          required: false,
          isYearInteger: false,
        },
        "hvac, plumbing, unknown",
      ),
    ).toEqual(["HVAC", "Plumbing"]);
    expect(
      coerceFieldValue(
        { key: "notes", label: "Notes", description: "Notes", kind: "text", required: false, isYearInteger: false },
        "N/A",
      ),
    ).toBeNull();
  });
});
