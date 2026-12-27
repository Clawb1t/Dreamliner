import type { DreamlinerOnePublicStatus } from "../../../bridge/dreamlinerOne.js";
import { APP_EMOJI } from "../../../core/appEmojis.js";
import { baseEmbed, type ResultContainer } from "../../../core/embeds.js";
import type { Translator } from "../../../i18n/index.js";
import { discordTimestamp } from "./time.js";

/** Kept in sync by hand with the website's DREAMLINER_ONE_PRICE — there's no shared package
 * between the two repos, and this is the one place the bot needs to display it. */
const PREMIUM_PRICE = "$1.99";

/** "Renews 24 January 2027 (in a month)", "Ends …" or "Doesn't expire". */
function periodText(status: DreamlinerOnePublicStatus, t: Translator): string | null {
  if (status.forever) return t("utility.one.doesntExpire", "Doesn't expire");
  const end = status.renewsAt ?? status.expiresAt;
  if (!end) return null;
  const at = new Date(end);
  const time = { date: discordTimestamp(at, "D"), relative: discordTimestamp(at, "R") };
  return status.renewsAt ? t("utility.one.renewsLine", "Renews {date} ({relative})", time) : t("utility.one.endsLine", "Ends {date} ({relative})", time);
}

/** The /premium reply: one title line and one line under it, so it stays small in the chat. */
export function buildPremiumEmbed(status: DreamlinerOnePublicStatus, t: Translator): ResultContainer {
  if (status.active) {
    const title = `${APP_EMOJI.bolt} **${t("utility.one.activeTitle", "Premium is active")}**`;
    const period = periodText(status, t);
    return baseEmbed().setDescription(period ? `${title}\n${period}` : title);
  }
  return baseEmbed().setDescription(
    `${APP_EMOJI.bolt} **${t("utility.one.title", "Premium")}** · ${t("utility.one.priceLine", "{price} a month", { price: PREMIUM_PRICE })}\n${t(
      "utility.one.pitch",
      "Your own bot name, avatar and banner, automatic translation, unlimited Autopilot and higher limits.",
    )}`,
  );
}
