/**
 * Writes sample Dreamliner One gift card PNGs (the image Dreamliner replies with when a gift link
 * is posted) so they can be looked at without Discord:
 *   npx tsx src/scripts/render-gift-cards.ts [outDir]
 * Defaults to the system temp folder.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderGiftCardUncached, type GiftCardInput } from "../plugins/utility/functions/oneGiftCard.js";

const outDir = process.argv[2] ?? join(tmpdir(), "dreamliner-gift-cards");
mkdirSync(outDir, { recursive: true });

const until = new Date(Date.now() + 30 * 86_400_000).toISOString();
const samples: Record<string, GiftCardInput> = {
  unclaimed: { days: 30, preview: false, state: { kind: "open" } },
  "unclaimed-forever": { days: null, preview: false, state: { kind: "open" } },
  claimed: { days: 30, preview: false, state: { kind: "claimed", guildName: "Northern Lights Aviation", memberName: "Coal", until } },
  "claimed-long-name": {
    days: null,
    preview: false,
    state: { kind: "claimed", guildName: "The Extremely Long Server Name Of Many Words And Gates", memberName: "a_member_with_a_long_name", until: null },
  },
  "used-up": { days: 30, preview: false, state: { kind: "used_up" } },
  expired: { days: 30, preview: false, state: { kind: "expired" } },
  preview: { days: 30, preview: true, state: { kind: "open" } },
  "preview-claimed": { days: 30, preview: true, state: { kind: "claimed", guildName: "Gate 14 Lounge", memberName: "Coal", until } },
};

for (const [name, input] of Object.entries(samples)) {
  const png = await renderGiftCardUncached(input);
  const path = join(outDir, `gift-${name}.png`);
  writeFileSync(path, png);
  console.log(`${path}  ${(png.length / 1024).toFixed(1)} KB`);
}
