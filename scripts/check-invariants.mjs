#!/usr/bin/env node
/**
 * QuoteBank structural invariant checker.
 * Encodes recurring runtime failure classes so they cannot regress before deployment.
 *
 * Usage:
 *   node scripts/check-invariants.mjs             # Check repository files
 *   node scripts/check-invariants.mjs --self-test # Prove every rule catches a broken sample
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();

function walkTsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".wrangler") {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsFiles(full, out);
    } else if (/\.(?:ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function rel(filePath) {
  return path.relative(ROOT, filePath);
}

const RULES = [
  {
    id: "no-unbound-worker-fetch",
    scope: [
      "packages/core/src",
      "packages/coordinator-do/src",
      "apps/search-relay/src",
    ],
    ignore: ["packages/core/src/contracts/index.ts"],
    check(file, content) {
      const m = content.match(
        /\bfetchImpl\s*\?\?\s*(?:globalThis\.)?fetch\b|fetchImpl\s*=\s*(?:globalThis\.)?fetch\b/,
      );
      if (!m) return null;
      return `${file}: raw unbound fetch default (${m[0]}). Fix: use resolveFetch(opts.fetchImpl) from @quotebank/core/contracts (prevents Cloudflare Workers Illegal invocation).`;
    },
    brokenSample: {
      file: "packages/core/src/acquire/example.ts",
      content: "const f = opts.fetchImpl ?? fetch;",
    },
  },
];

function runSelfTest() {
  const failures = [];
  for (const rule of RULES) {
    const msg = rule.check(rule.brokenSample.file, rule.brokenSample.content);
    if (!msg) {
      failures.push(`SELF-TEST FAILED: rule "${rule.id}" did NOT catch its broken sample!`);
    } else {
      console.log(`  [PASS catches broken sample] ${rule.id} -> ${msg}`);
    }
  }
  if (failures.length > 0) {
    for (const f of failures) console.error(f);
    process.exit(1);
  }
  console.log(
    `\nSelf-test passed: all ${RULES.length}/${RULES.length} invariant rules catch their broken samples.`,
  );
}

function runRepoCheck() {
  const violations = [];
  for (const rule of RULES) {
    for (const target of rule.scope) {
      const fullTarget = path.join(ROOT, target);
      const files =
        fs.existsSync(fullTarget) && fs.statSync(fullTarget).isDirectory()
          ? walkTsFiles(fullTarget)
          : fs.existsSync(fullTarget)
            ? [fullTarget]
            : [];
      for (const f of files) {
        const r = rel(f);
        if (rule.ignore.includes(r)) continue;
        const content = fs.readFileSync(f, "utf8");
        const violation = rule.check(r, content);
        if (violation) violations.push(violation);
      }
    }
  }
  if (violations.length > 0) {
    console.error("Invariant check FAILED:");
    for (const v of violations) console.error(`  - ${v}`);
    process.exit(1);
  }
  console.log(
    `Invariant check passed: ${RULES.length} structural rule clean across repository.`,
  );
}

if (process.argv.includes("--self-test")) {
  runSelfTest();
} else {
  runRepoCheck();
}
