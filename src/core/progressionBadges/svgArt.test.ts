import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isSafeBadgeSvg, parseImageDataUrl } from "./store.js";

const here = dirname(fileURLToPath(import.meta.url));
const creatorSvg = readFileSync(join(here, "__fixtures__", "creator-badge.svg"), "utf8");

test("art from the site's badge creator is accepted", () => {
  assert.equal(isSafeBadgeSvg(creatorSvg), true);
  assert.equal(isSafeBadgeSvg(`<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h1" fill="url(#g)"/></svg>`), true);
});

test("SVGs that could run code or load other files are refused", () => {
  const bad = [
    `<svg><script>alert(1)</script></svg>`,
    `<svg onload="alert(1)"></svg>`,
    `<svg><rect ONCLICK = "x()"/></svg>`,
    `<svg><foreignObject><div/></foreignObject></svg>`,
    `<svg><image href="https://example.com/a.png"/></svg>`,
    `<svg><use href="other.svg#a"/></svg>`,
    `<svg><a href="javascript:alert(1)"><rect/></a></svg>`,
    `<svg><rect fill="url(https://example.com/x)"/></svg>`,
    `<svg><style>@import url(x.css);</style></svg>`,
    `<!DOCTYPE svg [<!ENTITY x "y">]><svg/>`,
    `<html><svg/></html>`,
    `not an svg`,
  ];
  for (const svg of bad) assert.equal(isSafeBadgeSvg(svg), false, svg);
});

test("a creator data URL is stored as SVG", async () => {
  const dataUrl = `data:image/svg+xml;base64,${Buffer.from(creatorSvg).toString("base64")}`;
  const parsed = await parseImageDataUrl(dataUrl);
  assert.equal(parsed.contentType, "image/svg+xml");
  assert.equal(parsed.buffer.toString("utf8"), creatorSvg);
  const hostile = `data:image/svg+xml;base64,${Buffer.from('<svg onload="x()"/>').toString("base64")}`;
  await assert.rejects(parseImageDataUrl(hostile), /scripts, links or embedded files/);
});
