/**
 * The part of "make a clip" that talks to the person asking: shared by /clip, the recording
 * panel's Clip buttons and the "Clip this call" context menu, so all three behave and read the
 * same. The caller has already checked permissions and deferred the reply.
 */

import type { Guild, RepliableInteraction } from "discord.js";
import type { ResultEmbedOptions } from "../../../core/embeds.js";
import { resultEdit } from "../../../core/responses.js";
import { getClipUrl } from "../../../core/docsUrl.js";
import type { Translator } from "../../../i18n/index.js";
import type { ClipSession } from "./session.js";
import { createClipFromSession } from "./createClip.js";
import { playClipChime, playClipFailedChime } from "./notify.js";

/** Clip lengths offered as buttons (only those up to the server's clip_max_seconds). */
export const PANEL_CLIP_SECONDS = [30, 60, 120, 300] as const;

export function pluginNumber(pluginConfig: Record<string, unknown>, key: string, fallback: number): number {
  const value = Number(pluginConfig[key]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export async function exportClipAndReply(params: {
  interaction: RepliableInteraction;
  guild: Guild;
  session: ClipSession;
  ownerId: string;
  windowSeconds: number;
  pluginConfig: Record<string, unknown>;
  t: Translator;
  options: ResultEmbedOptions;
}): Promise<void> {
  const { interaction, guild, session, ownerId, windowSeconds, pluginConfig, t, options } = params;
  try {
    playClipChime(session.player);
  } catch {
    // A chime is a nicety; never let it stop the clip.
  }

  const result = await createClipFromSession({
    session,
    guild,
    ownerId,
    windowSeconds,
    retentionDays: pluginNumber(pluginConfig, "retention_days", 30),
  });

  if (!result.ok && result.reason === "nothing_captured") {
    await interaction.editReply(
      resultEdit(
        t("clipping.clipTitle", "Clip"),
        t("clipping.nothingCapturedBody", "Nobody's spoken in the last {seconds}s, so there's nothing to clip yet.", { seconds: windowSeconds }),
        { ...options, tone: "warning" },
      ),
    );
    return;
  }

  if (!result.ok) {
    try {
      // The session may have been torn down mid-export; the reply still tells the user.
      playClipFailedChime(session.player);
    } catch {
      // Ignore, see above.
    }
    await interaction.editReply(
      resultEdit(
        t("clipping.clipTitle", "Clip"),
        t("clipping.exportFailedBody", "Something went wrong exporting that clip. Try again in a moment."),
        { ...options, tone: "error" },
      ),
    );
    return;
  }

  await interaction.editReply(
    resultEdit(
      t("clipping.clipReadyTitle", "Clip ready"),
      t("clipping.clipReadyBody", "Captured the last {seconds}s: {url}", { seconds: windowSeconds, url: getClipUrl(result.clipId) }),
      { ...options, tone: "success", emoji: "<:icons_mic:1544417343252201552>" },
    ),
  );
}
