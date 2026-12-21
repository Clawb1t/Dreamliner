import { StickerFormatType, type Attachment, type Embed, type Message, type Sticker, type User } from "discord.js";

/** Where the images in a message are: uploads, stickers, link previews, and the same in forwarded messages. */

export type ImageSource = "upload" | "sticker" | "link" | "avatar";
export type MessageImage = { url: string; name: string; source: ImageSource };

/** Discord allows ten uploads in a message; anything past this many images is left alone. */
export const MAX_IMAGES_PER_MESSAGE = 10;
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

const IMAGE_CONTENT_TYPES = ["image/png", "image/apng", "image/jpeg", "image/webp", "image/gif", "image/bmp", "image/avif"];
const IMAGE_EXTENSIONS = [".png", ".apng", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".avif"];

function looksLikeImage(attachment: Pick<Attachment, "contentType" | "name">): boolean {
  const type = attachment.contentType?.toLowerCase() ?? "";
  if (IMAGE_CONTENT_TYPES.some((t) => type.startsWith(t))) return true;
  // Discord doesn't always set content_type (older messages, some upload paths), so fall back to
  // the filename rather than skip those silently.
  const name = attachment.name?.toLowerCase() ?? "";
  return IMAGE_EXTENSIONS.some((ext) => name.endsWith(ext));
}

/** Previews are only read through Discord's own image proxy, never from the linked site itself. */
function isDiscordProxy(url: string | null | undefined): url is string {
  if (!url) return false;
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === "https:" && (hostname.endsWith(".discordapp.net") || hostname === "cdn.discordapp.com");
  } catch {
    return false;
  }
}

type Part = {
  attachments?: { values(): Iterable<Attachment> } | null;
  stickers?: { values(): Iterable<Sticker> } | null;
  embeds?: readonly Pick<Embed, "image" | "thumbnail">[] | null;
};

export function messageImages(
  message: Pick<Message, "attachments" | "stickers" | "embeds" | "messageSnapshots">,
  options: { stickers: boolean; links: boolean; only?: ImageSource },
): MessageImage[] {
  const out: MessageImage[] = [];
  const seen = new Set<string>();
  const add = (image: MessageImage) => {
    if (out.length >= MAX_IMAGES_PER_MESSAGE || seen.has(image.url)) return;
    if (options.only && options.only !== image.source) return;
    seen.add(image.url);
    out.push(image);
  };
  const forwarded = message.messageSnapshots ? [...message.messageSnapshots.values()] : [];
  for (const part of [message, ...forwarded] as Part[]) {
    for (const attachment of part.attachments?.values() ?? []) {
      if (looksLikeImage(attachment) && attachment.size <= MAX_IMAGE_BYTES) {
        add({ url: attachment.url, name: attachment.name ?? "image", source: "upload" });
      }
    }
    if (options.stickers) {
      for (const sticker of part.stickers?.values() ?? []) {
        // Lottie stickers are drawings Discord makes itself, with no image file to look at.
        if (sticker.format !== StickerFormatType.Lottie) add({ url: sticker.url, name: sticker.name, source: "sticker" });
      }
    }
    if (options.links) {
      for (const embed of part.embeds ?? []) {
        for (const picture of [embed.image, embed.thumbnail]) {
          if (isDiscordProxy(picture?.proxyURL)) add({ url: picture.proxyURL, name: "link preview", source: "link" });
        }
      }
    }
  }
  return out;
}

/** Someone's profile picture, animated if it is, or null when they only have one of Discord's own. */
export function avatarImage(user: Pick<User, "avatarURL">): MessageImage | null {
  const url = user.avatarURL({ size: 512 });
  return url ? { url, name: "profile picture", source: "avatar" } : null;
}
