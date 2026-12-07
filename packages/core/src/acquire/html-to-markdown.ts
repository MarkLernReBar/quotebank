import { parse as parseHtml } from "node-html-parser";
import { normalizeUrl } from "../contracts/index.js";

export interface ExtractedDocument {
  readonly title: string;
  readonly markdown: string;
  readonly readableCharCount: number;
  readonly looksLikeJsShell: boolean;
  readonly discoveredLinks: string[];
}

const JS_SHELL_SIGNALS = [
  /__NEXT_DATA__/i,
  /<div[^>]+id=["'](?:root|app|__nuxt)["'][^>]*>\s*<\/div>/i,
  /enable javascript to run this app/i,
  /please enable javascript/i,
  /window\.__INITIAL_STATE__/i,
];

function collapseWhitespace(text: string): string {
  return text
    .replace(/[ \t]+/g, " ")
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractJsonLdLines(root: ReturnType<typeof parseHtml>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (line: string) => {
    const clean = collapseWhitespace(line);
    if (clean.length >= 6 && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  };

  const visit = (node: unknown, depth = 0): void => {
    if (!node || depth > 5) return;
    if (Array.isArray(node)) {
      for (const item of node.slice(0, 40)) visit(item, depth + 1);
      return;
    }
    if (typeof node !== "object") return;
    const obj = node as Record<string, unknown>;
    const rawType = obj["@type"];
    const types = Array.isArray(rawType) ? rawType.map(String) : rawType ? [String(rawType)] : [];
    const typeStr = types.join(" ").toLowerCase();

    if (typeStr.includes("person")) {
      const name = typeof obj.name === "string" ? obj.name.trim() : "";
      const title = typeof obj.jobTitle === "string" ? obj.jobTitle.trim() : "";
      const email = typeof obj.email === "string" ? obj.email.replace(/^mailto:/i, "").trim() : "";
      const sameAs = Array.isArray(obj.sameAs) ? obj.sameAs.map(String) : typeof obj.sameAs === "string" ? [obj.sameAs] : [];
      const li = sameAs.find((u) => /linkedin\.com\/in\//i.test(u));
      if (name && title) {
        push(`${name}, ${title}${email ? ` (${email})` : ""}${li ? ` ${li}` : ""}`);
      } else if (name && email) {
        push(`${name} (${email})`);
      }
    }

    if (
      typeStr.includes("organization") ||
      typeStr.includes("corporation") ||
      typeStr.includes("localbusiness")
    ) {
      const orgName = typeof obj.name === "string" ? obj.name.trim() : "";
      const email = typeof obj.email === "string" ? obj.email.replace(/^mailto:/i, "").trim() : "";
      if (orgName && email) push(`${orgName} contact email: ${email}`);
      const addr = obj.address as Record<string, unknown> | undefined;
      if (addr && typeof addr === "object") {
        const city = typeof addr.addressLocality === "string" ? addr.addressLocality.trim() : "";
        const region = typeof addr.addressRegion === "string" ? addr.addressRegion.trim() : "";
        if (orgName && city && region) {
          push(`${orgName} is headquartered in ${city}, ${region}.`);
        }
      }
      if (obj.founder) visit(obj.founder, depth + 1);
      if (obj.founders) visit(obj.founders, depth + 1);
      if (obj.employee) visit(obj.employee, depth + 1);
      if (obj.employees) visit(obj.employees, depth + 1);
      if (obj.member) visit(obj.member, depth + 1);
      if (obj.contactPoint) visit(obj.contactPoint, depth + 1);
    }

    if (typeStr.includes("contactpoint")) {
      const email = typeof obj.email === "string" ? obj.email.replace(/^mailto:/i, "").trim() : "";
      const ctype = typeof obj.contactType === "string" ? obj.contactType.trim() : "";
      if (email) push(`${ctype || "Contact"} email: ${email}`);
    }

    if (obj["@graph"]) visit(obj["@graph"], depth + 1);
    if (obj.author) visit(obj.author, depth + 1);
  };

  for (const script of root.querySelectorAll("script[type='application/ld+json']")) {
    const raw = script.text?.trim();
    if (!raw || raw.length > 120_000) continue;
    try {
      visit(JSON.parse(raw));
    } catch {
      // ignore malformed JSON-LD blocks
    }
  }
  return out;
}

const EXEC_CARD_TITLE_RE =
  /\b(?:chief\s+[a-z]+\s+officer|ceo|cro|cfo|coo|cto|cmo|president|founder|co-founder|vice\s+president|vp\s+of|vp\s+|svp\s+|evp\s+|head\s+of|managing\s+partner|general\s+manager|director\s+of)\b/i;

const PERSON_CARD_NAME_RE = /^[A-Z][a-z]{1,20}(?:\s+[A-Z]\.)?\s+[A-Z][a-zA-Z'-]{1,24}$/;

function extractLeadershipCardLines(root: ReturnType<typeof parseHtml>, baseUrl: string, title: string): string[] {
  const isPeoplePage = /\/(?:leadership|team|people|executives|management|about|company|board)/i.test(baseUrl) ||
    /\b(?:leadership|executive|team|management|board|founders)\b/i.test(title);
  if (!isPeoplePage) return [];

  const out: string[] = [];
  const seen = new Set<string>();
  const leafTexts: string[] = [];

  for (const el of root.querySelectorAll("h1, h2, h3, h4, h5, h6, p, span, div, dt, dd, figcaption")) {
    // Only inspect true leaf elements (no nested element children) to avoid concatenated card text
    const hasElementChild = el.childNodes.some((n) => n.nodeType === 1);
    if (hasElementChild) continue;
    const text = collapseWhitespace(el.text);
    if (text.length < 3 || text.length > 90) continue;
    if (leafTexts[leafTexts.length - 1] !== text) {
      leafTexts.push(text);
    }
  }

  for (let i = 0; i < leafTexts.length - 1; i += 1) {
    const a = leafTexts[i]!;
    const b = leafTexts[i + 1]!;
    if (PERSON_CARD_NAME_RE.test(a) && EXEC_CARD_TITLE_RE.test(b) && !seen.has(a)) {
      seen.add(a);
      const cleanTitle = b.replace(new RegExp(`^${a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*`, "i"), "").trim();
      if (cleanTitle.length >= 3) out.push(`${a}, ${cleanTitle}`);
    } else if (EXEC_CARD_TITLE_RE.test(a) && PERSON_CARD_NAME_RE.test(b) && !seen.has(b)) {
      seen.add(b);
      const cleanTitle = a.replace(new RegExp(`^${b.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*`, "i"), "").trim();
      if (cleanTitle.length >= 3) out.push(`${b}, ${cleanTitle}`);
    }
    if (out.length >= 25) break;
  }

  return out;
}

export function extractDocumentFromHtml(html: string, baseUrl: string): ExtractedDocument {
  const root = parseHtml(html || "");
  const title = collapseWhitespace(root.querySelector("title")?.text ?? "");

  // Extract structured JSON-LD (Organization, Person, founder, address, email) before stripping scripts
  const jsonLdLines = extractJsonLdLines(root);

  // Discover internal and key links before stripping navigation elements
  const links: string[] = [];
  const seenLinks = new Set<string>();
  for (const anchor of root.querySelectorAll("a[href]")) {
    const raw = (anchor.getAttribute("href") ?? "").trim();
    if (!raw || raw.startsWith("#") || raw.startsWith("mailto:") || raw.startsWith("tel:") || raw.startsWith("javascript:")) {
      continue;
    }
    try {
      const resolved = normalizeUrl(new URL(raw, baseUrl).toString());
      if ((resolved.startsWith("http://") || resolved.startsWith("https://")) && !seenLinks.has(resolved)) {
        seenLinks.add(resolved);
        links.push(resolved);
      }
    } catch {
      // ignore malformed href
    }
  }

  // Capture visible mailto (preserving anchor label) and tel strings
  const mailtos = root
    .querySelectorAll("a[href^='mailto:']")
    .map((a) => {
      const email = (a.getAttribute("href") ?? "").replace(/^mailto:/i, "").split("?")[0]?.trim();
      if (!email) return undefined;
      const label = collapseWhitespace(a.text ?? "");
      if (label && label.length <= 60 && !label.toLowerCase().includes(email.toLowerCase())) {
        return `${label} (${email})`;
      }
      return email;
    })
    .filter((v): v is string => Boolean(v));
  const tels = root
    .querySelectorAll("a[href^='tel:']")
    .map((a) => (a.getAttribute("href") ?? "").replace(/^tel:/i, "").trim())
    .filter((v): v is string => Boolean(v));

  for (const noisy of root.querySelectorAll("script, style, noscript, svg, template, iframe")) {
    noisy.remove();
  }
  if (root.querySelectorAll("main, article, section, p").length >= 3) {
    for (const nav of root.querySelectorAll("nav")) {
      nav.remove();
    }
  }

  const lines: string[] = [];
  if (title) {
    lines.push(`# ${title}`);
  }

  const metaDesc = root.querySelector("meta[name='description']")?.getAttribute("content");
  if (metaDesc && metaDesc.trim().length > 10) {
    lines.push(collapseWhitespace(metaDesc));
  }

  const semanticBlocks = root.querySelectorAll("h1, h2, h3, h4, h5, h6, p, li, td, th, address, blockquote, dt, dd, figcaption");
  const seenLines = new Set<string>();

  const leadershipCardLines = extractLeadershipCardLines(root, baseUrl, title);

  if (semanticBlocks.length > 0) {
    for (const el of semanticBlocks) {
      const text = collapseWhitespace(el.text);
      if (text.length < 3 || seenLines.has(text)) continue;
      seenLines.add(text);
      const tag = el.rawTagName.toLowerCase();
      if (tag === "h1") lines.push(`# ${text}`);
      else if (tag === "h2") lines.push(`## ${text}`);
      else if (tag === "h3" || tag === "h4" || tag === "h5" || tag === "h6") lines.push(`### ${text}`);
      else if (tag === "li") lines.push(`- ${text}`);
      else lines.push(text);
    }
  } else {
    const fallback = collapseWhitespace(root.text);
    if (fallback) lines.push(fallback);
  }

  for (const cardLine of leadershipCardLines) {
    if (!seenLines.has(cardLine)) {
      seenLines.add(cardLine);
      lines.push(cardLine);
    }
  }

  for (const ldLine of jsonLdLines) {
    if (!seenLines.has(ldLine)) {
      seenLines.add(ldLine);
      lines.push(ldLine);
    }
  }

  if (mailtos.length > 0) {
    lines.push(`Published emails: ${[...new Set(mailtos)].join(", ")}`);
  }
  if (tels.length > 0) {
    lines.push(`Published phones: ${[...new Set(tels)].join(", ")}`);
  }

  const markdown = collapseWhitespace(lines.join("\n")).slice(0, 24_000);
  const readableCharCount = markdown.replace(/[#\-*\s]/g, "").length;
  const looksLikeJsShell =
    readableCharCount < 400 && JS_SHELL_SIGNALS.some((re) => re.test(html));

  return {
    title,
    markdown,
    readableCharCount,
    looksLikeJsShell,
    discoveredLinks: links.slice(0, 120),
  };
}

export async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const hashBuf = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hashBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
