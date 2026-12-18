import assert from "node:assert/strict";
import { test } from "node:test";
import { BlogValidationError, blogDocAssetIds, blogReadMinutes, isBlogSlug, parseBlogDoc, slugify, youtubeId } from "./doc.js";

test("slugify makes clean links", () => {
  assert.equal(slugify("Hello, World!"), "hello-world");
  assert.equal(slugify("  Dreamliner’s new   Café  "), "dreamliners-new-cafe");
  assert.equal(slugify("!!!"), "");
  assert.ok(isBlogSlug("release-notes-2026"));
  assert.ok(!isBlogSlug("Bad Slug"));
  assert.ok(!isBlogSlug("double--hyphen"));
});

test("a minimal post gets every default", () => {
  const doc = parseBlogDoc({ title: "Hello" });
  assert.equal(doc.category, "announcements");
  assert.equal(doc.cover.style, "banner");
  assert.equal(doc.layout.toc, true);
  assert.deepEqual(doc.blocks, []);
});

test("posts need a title and valid blocks", () => {
  assert.throws(() => parseBlogDoc({ title: "  " }), BlogValidationError);
  assert.throws(() => parseBlogDoc({ title: "x", blocks: [{ id: "a", type: "script" }] }), BlogValidationError);
  assert.throws(() => parseBlogDoc({ title: "x", cover: { color: "red" } }), BlogValidationError);
});

test("links can't run script", () => {
  const button = (href: string) => ({ title: "x", blocks: [{ id: "b", type: "buttons", items: [{ label: "Go", href }] }] });
  assert.doesNotThrow(() => parseBlogDoc(button("https://dreamliner.site")));
  assert.doesNotThrow(() => parseBlogDoc(button("/premium")));
  assert.throws(() => parseBlogDoc(button("javascript:alert(1)")), BlogValidationError);
  assert.throws(() => parseBlogDoc(button("//evil.example")), BlogValidationError);
});

test("YouTube links are recognised", () => {
  assert.equal(youtubeId("https://www.youtube.com/watch?v=dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  assert.equal(youtubeId("https://youtu.be/dQw4w9WgXcQ?t=3"), "dQw4w9WgXcQ");
  assert.equal(youtubeId("https://youtube.com/shorts/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  assert.equal(youtubeId("https://vimeo.com/123"), null);
});

test("reading time and images", () => {
  const words = Array.from({ length: 660 }, () => "word").join(" ");
  const doc = parseBlogDoc({
    title: "Long",
    cover: { style: "image", imageAssetId: "cover1" },
    blocks: [
      { id: "t", type: "text", md: words },
      { id: "i", type: "image", assetId: "img1" },
      { id: "g", type: "gallery", images: [{ assetId: "g1" }, { assetId: "g2" }] },
    ],
  });
  assert.equal(blogReadMinutes(doc), 3);
  assert.deepEqual(blogDocAssetIds(doc), ["cover1", "img1", "g1", "g2"]);
});
