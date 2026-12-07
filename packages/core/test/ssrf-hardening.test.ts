import { describe, expect, it } from "vitest";
import { isSafePublicHttpUrl } from "../src/acquire/fetcher.js";

describe("SSRF hardening regressions (isSafePublicHttpUrl)", () => {
  it("blocks trailing-dot loopback, local, internal, and metadata FQDNs", () => {
    for (const url of [
      "http://localhost./",
      "http://localhost../",
      "http://api.localhost./",
      "http://service.internal./",
      "http://printer.local./",
      "http://metadata.google.internal./",
      "http://metadata.azure.internal/",
      "http://instance-data/",
      "http://127.0.0.1./",
    ]) {
      const res = isSafePublicHttpUrl(url);
      expect(res.ok, `Expected ${url} to be blocked`).toBe(false);
    }
  });

  it("blocks obfuscated numeric, octal, hex, short, private, CGNAT, and multicast IPv4", () => {
    for (const url of [
      "http://127.0.0.1/",
      "http://2130706433/",
      "http://0x7f000001/",
      "http://0177.0.0.1/",
      "http://127.1/",
      "http://10.0.0.1/",
      "http://172.16.0.1/",
      "http://192.168.1.1/",
      "http://100.64.0.1/",
      "http://169.254.169.254/latest/meta-data/",
      "http://198.18.0.1/",
      "http://224.0.0.1/",
      "http://255.255.255.255/",
    ]) {
      const res = isSafePublicHttpUrl(url);
      expect(res.ok, `Expected ${url} to be blocked`).toBe(false);
    }
  });

  it("blocks NAT64, 6to4, ULA, link-local, loopback, IPv4-mapped, and multicast IPv6 literals", () => {
    for (const url of [
      "http://[::1]/",
      "http://[::ffff:169.254.169.254]/",
      "http://[0:0:0:0:0:0:0:1]/",
      "http://[::127.0.0.1]/",
      "http://[64:ff9b::127.0.0.1]/",
      "http://[2002:7f00:1::]/",
      "http://[fe80::1]/",
      "http://[fc00::1]/",
      "http://[fd12:3456:789a::1]/",
      "http://[100::1]/",
      "http://[ff02::1]/",
      "http://[2001:db8::1]/",
    ]) {
      const res = isSafePublicHttpUrl(url);
      expect(res.ok, `Expected ${url} to be blocked`).toBe(false);
    }
  });

  it("blocks credentials in URLs and non-HTTP(S) schemes", () => {
    for (const url of [
      "https://user:pass@public.example/secret",
      "https://token@public.example/secret",
      "file:///etc/passwd",
      "gopher://127.0.0.1:6379/_INFO",
      "ftp://public.example/archive.zip",
    ]) {
      const res = isSafePublicHttpUrl(url);
      expect(res.ok, `Expected ${url} to be blocked`).toBe(false);
    }
  });

  it("allows standard public HTTP(S) domains", () => {
    for (const url of [
      "https://acme.example/about",
      "https://docs.northstar.example/reference/api",
      "https://example.com./careers",
    ]) {
      const res = isSafePublicHttpUrl(url);
      expect(res.ok, `Expected ${url} to be allowed`).toBe(true);
    }
  });
});
