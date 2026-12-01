// Read-only audit of src/ui/styles/*.css against docs/design/DESIGN_SPEC.md tokens.
// Counts declarations in component stylesheets (excluding tokens.css definitions)
// that still write raw z-index, border-radius, font-size, or hex colors instead of CSS variables.
//
// Usage:
//   node scripts/check-css-tokens.mjs          # print per-file Markdown table
//   node scripts/check-css-tokens.mjs --json   # print structured JSON summary
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stylesDir = path.join(root, "src", "ui", "styles");
const asJson = process.argv.includes("--json");

/** Strip CSS comments and inline data URIs so SVG path data never skews CSS counts. */
function stripNoise(css) {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
    .replace(/url\(\s*(?:"data:[^"]*"|'data:[^']*'|data:[^)]*)\s*\)/gi, "url(data:excluded)");
}

function isTokenized(value) {
  return value.includes("var(--");
}

function isAllowedRawZIndex(value) {
  const v = value.replace(/!important/gi, "").trim().toLowerCase();
  return v === "auto" || v === "inherit" || v === "initial" || v === "unset";
}

function isAllowedRawRadius(value) {
  const clean = value.replace(/!important/gi, "").trim();
  if (!clean) return true;
  const parts = clean.split(/\s+/);
  return parts.every((part) => {
    const p = part.toLowerCase();
    return p === "0" || p === "0px" || p === "50%" || p === "999px" || p === "9999px" || p === "inherit";
  });
}

function isAllowedRawFontSize(value) {
  const v = value.replace(/!important/gi, "").trim().toLowerCase();
  return v === "inherit" || v === "initial" || v === "unset" || v === "0" || v === "100%" || v === "1rem";
}

function auditCssFile(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  const clean = stripNoise(raw);

  let zIndex = 0;
  let borderRadius = 0;
  let fontSize = 0;
  let hexColors = 0;

  for (const m of clean.matchAll(/(?<![-\w])z-index\s*:\s*([^;{}]+)/gi)) {
    const val = m[1].trim();
    if (!isTokenized(val) && !isAllowedRawZIndex(val)) zIndex++;
  }

  for (const m of clean.matchAll(/(?<![-\w])border-(?:(?:top|bottom)-(?:left|right)-|(?:start|end)-(?:start|end)-)?radius\s*:\s*([^;{}]+)/gi)) {
    const val = m[1].trim();
    // Flag any radius declaration that contains a raw length literal outside 0 / 50% / 999px,
    // even in multi-corner shorthand where one corner was left as raw px.
    const withoutVars = val.replace(/calc\([^)]*var\(--[^)]+\)[^)]*\)/gi, "0").replace(/var\(--[^)]+\)/gi, "0");
    if (!isAllowedRawRadius(withoutVars)) borderRadius++;
  }

  for (const m of clean.matchAll(/(?<![-\w])font-size\s*:\s*([^;{}]+)/gi)) {
    const val = m[1].trim();
    if (!isTokenized(val) && !isAllowedRawFontSize(val)) fontSize++;
  }

  // Exclude pure alpha-mask black (#000 / #000000 inside radial-gradient/color-mix masks is still a hex literal;
  // count every #hex outside tokens.css so theme/preview swatches remain visible in the audit).
  for (const _ of clean.matchAll(/#[0-9a-fA-F]{3,8}\b/g)) {
    hexColors++;
  }

  return { zIndex, borderRadius, fontSize, hexColors };
}

const files = fs
  .readdirSync(stylesDir)
  .filter((name) => name.endsWith(".css") && name !== "tokens.css")
  .sort();

const rows = files.map((file) => {
  const counts = auditCssFile(path.join(stylesDir, file));
  return { file: `src/ui/styles/${file}`, ...counts };
});

const totals = rows.reduce(
  (acc, r) => ({
    zIndex: acc.zIndex + r.zIndex,
    borderRadius: acc.borderRadius + r.borderRadius,
    fontSize: acc.fontSize + r.fontSize,
    hexColors: acc.hexColors + r.hexColors,
  }),
  { zIndex: 0, borderRadius: 0, fontSize: 0, hexColors: 0 },
);

if (asJson) {
  console.log(JSON.stringify({ scope: "src/ui/styles/*.css (excluding tokens.css)", files: rows, totals }, null, 2));
} else {
  console.log("| 文件 | 裸写 `z-index` | 裸写 `border-radius` | 裸写 `font-size` | 十六进制颜色 `#...` |");
  console.log("| --- | ---: | ---: | ---: | ---: |");
  for (const r of rows) {
    console.log(`| \`${r.file}\` | ${r.zIndex} | ${r.borderRadius} | ${r.fontSize} | ${r.hexColors} |`);
  }
  console.log(`| **合计（${rows.length} 个文件）** | **${totals.zIndex}** | **${totals.borderRadius}** | **${totals.fontSize}** | **${totals.hexColors}** |`);
}
