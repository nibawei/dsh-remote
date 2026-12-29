/**
 * Regenerate `public/remote-theme.css` from `worker/src/theme.ts`.
 *
 * The Worker has no assets binding, so its pages inline the stylesheet while
 * the plugin serves the same sheet as a file. The two must be byte-identical;
 * `worker/test/theme.mjs` fails the suite when they drift, and this script is
 * how you fix it:
 *
 *   node worker/scripts/sync-theme.mjs
 *
 * Edit the CSS in `worker/src/theme.ts` (the only copy anything reads at
 * runtime), then run this. It never touches the TypeScript side.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const themePath = join(root, "worker/src/theme.ts");
const cssPath = join(root, "public/remote-theme.css");

const MARKER = "export const PAGE_CSS = String.raw`";

/** Pull PAGE_CSS out of theme.ts. */
export function readThemeCss(source = readFileSync(themePath, "utf8")) {
  const start = source.indexOf(MARKER);
  if (start < 0) throw new Error(`PAGE_CSS marker not found in ${themePath}`);
  const from = start + MARKER.length;
  // The terminator is the first backtick followed by `;` after the sheet starts:
  // `page()` below carries its own backtick template, so "last" would overshoot.
  const end = source.indexOf("`;", from);
  if (end < 0) throw new Error("PAGE_CSS terminator not found");
  return source.slice(from, end);
}

/** Write the stylesheet file. */
export function writeThemeCss(css = readThemeCss()) {
  writeFileSync(cssPath, css, "utf8");
  return cssPath;
}

// Only regenerate when run as a script; the test imports the helpers above.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const css = readThemeCss();
  writeThemeCss(css);
  console.log(`wrote ${cssPath} (${css.length} chars)`);
}
