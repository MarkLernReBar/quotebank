import {
  EvidencePageSchema,
  normalizeUrl,
  type EvidencePage,
} from "../contracts/index.js";
import { sha256Hex } from "./html-to-markdown.js";

export interface PageBankPort {
  get(url: string): Promise<EvidencePage | null>;
  put(page: EvidencePage): Promise<void>;
  has(url: string): Promise<boolean>;
}

/** In-memory content-addressed Page Bank for local development, tests, and deterministic replay. */
export class MemoryPageBank implements PageBankPort {
  private readonly store = new Map<string, EvidencePage>();

  async get(url: string): Promise<EvidencePage | null> {
    const key = normalizeUrl(url);
    return this.store.get(key) ?? null;
  }

  async put(page: EvidencePage): Promise<void> {
    this.store.set(normalizeUrl(page.normalizedUrl), page);
  }

  async has(url: string): Promise<boolean> {
    return this.store.has(normalizeUrl(url));
  }

  size(): number {
    return this.store.size;
  }

  entries(): EvidencePage[] {
    return [...this.store.values()];
  }
}

export interface R2BucketLike {
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  put(
    key: string,
    value: string,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<unknown>;
  head(key: string): Promise<unknown | null>;
}

/**
 * Cloudflare R2 content-addressed Page Bank ($0 egress, zero AWS).
 * Every fetched page is stored once under `pages/<sha256(normalizedUrl)>.json`.
 */
export class R2PageBank implements PageBankPort {
  private readonly bucket: R2BucketLike;
  private readonly localCache = new Map<string, EvidencePage>();

  constructor(bucket: R2BucketLike) {
    this.bucket = bucket;
  }

  async objectKey(url: string): Promise<string> {
    const digest = await sha256Hex(normalizeUrl(url));
    return `pages/${digest}.json`;
  }

  async get(url: string): Promise<EvidencePage | null> {
    const norm = normalizeUrl(url);
    const memo = this.localCache.get(norm);
    if (memo) return memo;

    const obj = await this.bucket.get(await this.objectKey(norm));
    if (!obj) return null;
    const parsed = EvidencePageSchema.safeParse(JSON.parse(await obj.text()));
    if (!parsed.success) return null;
    this.localCache.set(norm, parsed.data);
    return parsed.data;
  }

  async put(page: EvidencePage): Promise<void> {
    const norm = normalizeUrl(page.normalizedUrl);
    this.localCache.set(norm, page);
    await this.bucket.put(await this.objectKey(norm), JSON.stringify(page), {
      httpMetadata: { contentType: "application/json" },
    });
  }

  async has(url: string): Promise<boolean> {
    const norm = normalizeUrl(url);
    if (this.localCache.has(norm)) return true;
    const head = await this.bucket.head(await this.objectKey(norm));
    return head !== null;
  }
}
