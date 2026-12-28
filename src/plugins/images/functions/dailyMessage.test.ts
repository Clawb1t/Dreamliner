import { test } from "node:test";
import assert from "node:assert/strict";
import { ComponentType, MessageFlags, type Guild } from "discord.js";
import { IMAGE_SOURCES, zDailyImageMessage, zImageDailySend, type DailyImageMessage } from "../../../config/schemas/images.js";
import { dailyPostPayload, plainText, renderDailyPost } from "./dailyMessage.js";
import { IMAGE_PROVIDERS, type ImageResult } from "./sources.js";

const guild = {
  id: "1",
  name: "Northwind",
  memberCount: 42,
  iconURL: () => "https://cdn.example/guild.png",
  client: { user: { displayAvatarURL: () => "https://cdn.example/bot.png" } },
} as unknown as Guild;

const cat = (n = 1): ImageResult => ({ url: `https://img.example/${n}.jpg`, credit: "via [TheCatAPI](<https://thecatapi.com>)" });

function build(message: Partial<DailyImageMessage>, images: ImageResult[] = [cat()], options = { pingRoles: [] as string[], silent: false }) {
  const send = { source: "cat" as const, timezone: "Europe/London", message: zDailyImageMessage.parse(message) };
  const post = renderDailyPost(send, images, { guild, channelId: "9", count: 7, now: new Date("2026-12-28T12:00:00Z") });
  return { post, payload: dailyPostPayload(post, options) };
}

type Node = { type: number; content?: string; components?: Node[]; accessory?: Node; items?: unknown[]; accentColor?: number };
const nodes = (list: unknown): Node[] => (list as Node[]).flatMap((n) => [n, ...nodes(n.components ?? []), ...(n.accessory ? [n.accessory] : [])]);
const textLength = (list: unknown) => nodes(list).reduce((sum, n) => sum + (n.content?.length ?? 0), 0);

test("a send saved before this existed keeps the standard look", () => {
  const send = zImageDailySend.parse({ id: 1, channel_id: "9", source: "cat" });
  assert.equal(send.message.style, "card");
  const { payload } = build(send.message);
  const container = payload.components[0] as unknown as Node;
  assert.equal(payload.components.length, 1);
  assert.equal(container.type, ComponentType.Container);
  assert.equal(container.accentColor, undefined);
  assert.deepEqual(container.components!.map((c) => c.type), [
    ComponentType.TextDisplay,
    ComponentType.MediaGallery,
    ComponentType.Separator,
    ComponentType.TextDisplay,
  ]);
  assert.match(container.components![0]!.content!, /^\*\*.+ Daily Cat\*\*$/);
  assert.equal(container.components![3]!.content, "-# via [TheCatAPI](<https://thecatapi.com>)");
  assert.deepEqual(payload.allowedMentions, { parse: [], roles: [] });
});

test("no box posts just the image, with nothing around it", () => {
  const { payload } = build({ style: "none", show_credit: false });
  assert.deepEqual(payload.components.map((c) => c.type), [ComponentType.MediaGallery]);
  assert.ok(payload.flags & MessageFlags.IsComponentsV2);
  assert.equal(payload.embeds, undefined);
});

test("embeds group several images and keep the credit in the text", () => {
  const { payload } = build({ style: "embed", image_count: 3, color: 0xff0000 }, [cat(1), cat(2), cat(3)]);
  assert.equal(payload.embeds!.length, 3);
  const list = payload.embeds as Array<{ url?: string; description?: string; color?: number }>;
  assert.equal(new Set(list.map((e) => e.url)).size, 1);
  assert.ok(list[0]!.url);
  assert.match(list[0]!.description!, /TheCatAPI/);
  assert.equal(list[0]!.color, 0xff0000);
  assert.equal(payload.flags & MessageFlags.IsComponentsV2, 0);
});

test("placeholders fill in, and a hand-placed credit isn't repeated", () => {
  const { post } = build({ title: "{type} #{count}", description: "{weekday} {date}\n{credit}", thread: { enabled: true, name: "x", auto_archive_minutes: 60 } });
  assert.equal(post.title, "Cat #7");
  assert.match(post.description, /^Monday 28 December 2026\n/);
  assert.equal(post.credit, "");
});

test("only chosen roles can ping, whatever the text says", () => {
  const { payload } = build({ content: "@everyone <@&5>" }, [cat()], { pingRoles: ["77"], silent: true });
  assert.deepEqual(payload.allowedMentions, { parse: [], roles: ["77"] });
  assert.match((payload.components[0] as unknown as Node).content!, /^<@&77> /);
  assert.ok(payload.flags & MessageFlags.SuppressNotifications);
});

test("links that aren't http(s) and unfinished buttons are left out", () => {
  const { post } = build({
    title_url: "javascript:alert(1)",
    buttons: [
      { label: "Image", url: "{image_url}", emoji: "" },
      { label: "", url: "https://ok.example", emoji: "" },
      { label: "Bad", url: "nope", emoji: "" },
    ],
  });
  assert.equal(post.titleUrl, null);
  assert.deepEqual(post.buttons, [{ label: "Image", url: "https://img.example/1.jpg", emoji: "" }]);
});

test("every layout stays inside Discord's limits with everything filled in", () => {
  const long = "x".repeat(2_000);
  for (const style of ["card", "embed", "none"] as const) {
    for (const image_position of ["top", "middle", "bottom"] as const) {
      const { payload, post } = build(
        {
          style, image_position, content: long, title: "t".repeat(256), description: long, author_name: "a".repeat(256), footer_text: "f".repeat(1_000),
          thumbnail: "guild", timestamp: true, divider: true, color: 1, image_count: 4,
          fields: Array.from({ length: 10 }, () => ({ name: "n".repeat(256), value: "v".repeat(1_024), inline: true })),
          buttons: Array.from({ length: 5 }, () => ({ label: "Open", url: "https://ok.example", emoji: "" })),
        },
        [cat(1), cat(2), cat(3), cat(4)],
        { pingRoles: ["111111111111111111", "222222222222222222", "333333333333333333", "444444444444444444", "555555555555555555"], silent: false },
      );
      assert.ok(post.credit, "the credit keeps its space");
      assert.ok(nodes(payload.components).length <= 40, `${style} ${image_position} components`);
      assert.ok(textLength(payload.components) <= 4_000, `${style} ${image_position} text ${textLength(payload.components)}`);
      if (payload.embeds) {
        const total = JSON.stringify(payload.embeds.map((e) => ({ ...(e as object), url: "", image: "" }))).length;
        assert.ok((payload.content?.length ?? 0) <= 2_000);
        assert.ok(total <= 6_000 + 600, `embed ${total}`);
      }
      for (const n of nodes(payload.components)) if (n.type === ComponentType.TextDisplay) assert.ok(n.content!.length > 0, "no empty text");
    }
  }
});

test("a card with everything removed is still postable", () => {
  const { payload } = build({ title: "", show_credit: false, thumbnail: "guild" });
  assert.deepEqual((payload.components[0] as unknown as Node).components!.map((c) => c.type), [ComponentType.MediaGallery]);
});

test("plain text drops markup, and every source has a provider", () => {
  assert.equal(plainText("<:a:123> [Hi](<https://x.y>)  there"), "Hi there");
  for (const source of IMAGE_SOURCES) assert.ok(IMAGE_PROVIDERS[source].url.startsWith("https://"));
});
