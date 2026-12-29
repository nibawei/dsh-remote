/**
 * The stylesheet exists twice: once inlined in `worker/src/theme.ts` (the
 * Worker has no assets binding) and once as `public/remote-theme.css` (the file
 * the plugin serves). They must stay byte-identical, or a page looks different
 * depending on which runtime drew it.
 *
 * Run: node test/theme.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readThemeCss } from "../scripts/sync-theme.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const cssPath = join(here, "..", "..", "public", "remote-theme.css");

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`  ok  ${name}`);
}

const inlined = readThemeCss();
const served = readFileSync(cssPath, "utf8");

console.log("theme");

check("the two copies are byte-identical", () => {
  assert.equal(
    inlined,
    served,
    "PAGE_CSS and public/remote-theme.css drifted — run: node worker/scripts/sync-theme.mjs",
  );
});

check("the inlined sheet carries no backtick (it would close the template)", () => {
  assert.ok(!inlined.includes("`"), "a backtick inside PAGE_CSS truncates the String.raw template");
});

check("the inlined sheet carries no interpolation marker", () => {
  assert.ok(!inlined.includes("${"), "`${` would be evaluated by the template but stay literal in the file");
});

check("braces balance", () => {
  let depth = 0;
  for (const char of inlined) {
    if (char === "{") depth += 1;
    else if (char === "}") depth -= 1;
    assert.ok(depth >= 0, "a closing brace appeared before its opening brace");
  }
  assert.equal(depth, 0, "the stylesheet has unbalanced braces");
});

check("every primitive the Worker's own pages use is present", () => {
  for (const selector of [".auth", ".auth-card", ".auth-btn", ".auth-code", ".status-hero", ".status-rows", ".status-row"]) {
    assert.ok(inlined.includes(selector), `missing ${selector}`);
  }
});

check("both colour schemes are declared", () => {
  assert.ok(inlined.includes("@media (prefers-color-scheme: dark)"), "no dark scheme block");
  assert.ok(inlined.includes("color-scheme: light dark"));
});

console.log(`\n${passed} checks passed`);
