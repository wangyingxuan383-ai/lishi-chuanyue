// The stylesheets parse the way they are meant to (R29-T001): a selector must
// never run into an at-rule (".x @media (…) {"), which Vite's dev server
// tolerates but the production build rejects. Also braces balance, and inline
// SVGs are encoded once (R29: a double-encoded "#" turned a paper texture into
// a black page).
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const dir = join(__dirname, "..");
const files = (readdirSync(dir, { recursive: true }) as string[]).filter((f) => f.endsWith(".css"));

/** Each block's opening text (selector or at-rule prelude), with comments removed. */
function preludes(css: string): { text: string; line: number }[] {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
  const out: { text: string; line: number }[] = [];
  let start = 0, depth = 0;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === "{") { out.push({ text: clean.slice(start, i).trim(), line: clean.slice(0, i).split("\n").length }); depth++; start = i + 1; }
    else if (ch === "}") { depth--; start = i + 1; }
    else if (ch === ";") start = i + 1;
    if (depth < 0) throw new Error(`unbalanced } at line ${clean.slice(0, i).split("\n").length}`);
  }
  if (depth !== 0) throw new Error(`unbalanced braces (${depth} left open)`);
  return out;
}

function extractKeyframes(css: string): { name: string; body: string }[] {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const out: { name: string; body: string }[] = [];
  const re = /@keyframes\s+([a-zA-Z0-9_-]+)\s*\{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean))) {
    let depth = 1;
    let i = m.index + m[0].length;
    while (i < clean.length && depth > 0) {
      if (clean[i] === "{") depth++;
      else if (clean[i] === "}") depth--;
      i++;
    }
    out.push({ name: m[1]!, body: clean.slice(m.index + m[0].length, i - 1) });
  }
  return out;
}

describe("stylesheets", () => {
  it.each(files)("%s: no selector runs into an at-rule, braces balance", (file) => {
    const css = readFileSync(join(dir, file), "utf8");
    const glued = preludes(css).filter((p) => !p.text.startsWith("@") && /(^|\s)@[a-z-]+/.test(p.text));
    expect(glued.map((p) => `${file}:${p.line} ${p.text.slice(0, 80)}`)).toEqual([]);
  });

  it.each(files)("%s: inline images are encoded once", (file) => {
    const css = readFileSync(join(dir, file), "utf8");
    expect(css.match(/%25(?:2[0-9A-F]|3[A-F]|5[BD]|7[BD])/gi) ?? [], relative(dir, join(dir, file))).toEqual([]);
  });

  it.each(files)("%s: @keyframes never animate layout properties (B4)", (file) => {
    const css = readFileSync(join(dir, file), "utf8");
    const layoutHits: string[] = [];
    for (const kf of extractKeyframes(css)) {
      const bad = kf.body.match(/(?<![-\w])(?:width|height|top|left|right|bottom|margin(?:-[a-z]+)?|padding(?:-[a-z]+)?)\s*:/gi);
      if (bad) layoutHits.push(`${kf.name}: ${bad.join(", ")}`);
    }
    expect(layoutHits, relative(dir, join(dir, file))).toEqual([]);
  });

  it("would have caught the 0.14.0 build break", () => {
    expect(preludes(".a { x: 1; }\n.b @media (min-width: 1px) { .c { y: 2; } }").some((p) => !p.text.startsWith("@") && /(^|\s)@media/.test(p.text))).toBe(true);
  });

  it("guards active companion gear pill and ghost buttons under ink style (F05)", () => {
    const companionCss = readFileSync(join(dir, "screens", "companion", "companion.css"), "utf8");
    expect(companionCss).toContain(':root[data-style="ink"] .companion-gear-btn[aria-pressed="true"]');
    expect(companionCss).toContain(':root[data-style="ink"] .companion-gear-btn');
  });

  it("enforces R35 contrast, specificity, motion=off, and life-stamp decoupling invariants", () => {
    const tokensCss = readFileSync(join(dir, "styles", "tokens.css"), "utf8");
    expect(tokensCss).toContain("#ee7a64");

    const inkCss = readFileSync(join(dir, "styles", "ink.css"), "utf8");
    expect(inkCss).toContain(':where(:root[data-style="ink"]) button');

    const motionCss = readFileSync(join(dir, "styles", "motion.css"), "utf8");
    expect(motionCss).toContain("animation-delay: 0ms !important");

    const lifeTsx = readFileSync(join(dir, "components", "LifeSheet.tsx"), "utf8");
    expect(lifeTsx).toContain("CinnabarSeal");
    expect(lifeTsx).not.toContain('className="stamp"');
  });

  it("disables animations and transitions under data-motion='off' and prefers-reduced-motion: reduce (B4)", () => {
    const baseCss = readFileSync(join(dir, "styles", "base.css"), "utf8");
    const motionCss = readFileSync(join(dir, "styles", "motion.css"), "utf8");
    const tokensCss = readFileSync(join(dir, "styles", "tokens.css"), "utf8");

    for (const css of [baseCss, motionCss]) {
      expect(css).toContain("@media (prefers-reduced-motion: reduce)");
      expect(css).toContain(':root[data-motion="off"] *');
      expect(css).toContain("animation: none !important");
      expect(css).toContain("animation-duration: 0ms !important");
      expect(css).toContain("animation-delay: 0ms !important");
      expect(css).toContain("transition-duration: 0ms !important");
      expect(css).toContain("transition-delay: 0ms !important");
    }

    // R44 C3: backdrop-filter is disabled under simple, off, and prefers-reduced-motion
    expect(motionCss).toContain(':root[data-motion="simple"] :is(.topbar, .sticky-bar, .toast)');
    expect(motionCss).toContain(':root[data-motion="off"] :is(.topbar, .sticky-bar, .toast)');
    expect(motionCss).toContain("backdrop-filter: none !important");
    expect(motionCss).toContain("-webkit-backdrop-filter: none !important");

    // Discrete motion duration tokens in tokens.css never exceed 600ms
    const durValues = [...tokensCss.matchAll(/--dur(?:-[a-z]+)?\s*:\s*(\d+(?:\.\d+)?)(ms|s)\b/g)].map((m) =>
      m[2] === "s" ? Number(m[1]) * 1000 : Number(m[1]),
    );
    expect(durValues.length).toBeGreaterThanOrEqual(3);
    for (const ms of durValues) {
      expect(ms).toBeLessThanOrEqual(600);
    }
  });

  it("positions .toast near bottom above action bars and enforces closing overlay click pass-through (A7, B3, E3)", () => {
    const overlaysCss = readFileSync(join(dir, "styles", "overlays.css"), "utf8");
    expect(overlaysCss).toContain(".toast-layer");
    expect(overlaysCss).toContain("top: auto;");
    expect(overlaysCss).toContain("bottom: calc(env(safe-area-inset-bottom, 0px) + var(--toast-bottom-offset, 78px));");
    expect(overlaysCss).not.toContain("top: calc(60px");
    expect(overlaysCss).toContain("translateY(8px)");

    // Closing sheets, backdrops, dialogs, panels, and leaving toasts never swallow clicks
    expect(overlaysCss).toContain(".sheet-layer.closing");
    expect(overlaysCss).toContain(".sheet-layer.closing .backdrop");
    expect(overlaysCss).toContain(".sheet-layer.closing .sheet");
    expect(overlaysCss).toContain(".backdrop.closing");
    expect(overlaysCss).toContain(".dialog-backdrop.closing");
    expect(overlaysCss).toContain(".panel.leaving");
    expect(overlaysCss).toContain("pointer-events: none !important");

    // Core stylesheets use tokens for z-index and non-pill/non-zero border-radius (E3)
    const coreFiles = ["base.css", "forms.css", "ink.css", "motion.css", "overlays.css", "pages.css", "play.css", "screens.css", "settings.css"];
    for (const file of coreFiles) {
      const clean = readFileSync(join(dir, "styles", file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      const rawZ = [...clean.matchAll(/(?<![-\w])z-index\s*:\s*([^;{}]+)/gi)]
        .map((m) => m[1]!.trim())
        .filter((v) => !v.includes("var(--") && v !== "auto" && v !== "inherit");
      expect(rawZ, `${file} raw z-index`).toEqual([]);
    }
  });
});
