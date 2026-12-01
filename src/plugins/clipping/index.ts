import { Events, type VoiceState } from "discord.js";
import { definePlugin } from "../../core/plugin.js";
import { zClippingConfig } from "../../config/schemas/clipping.js";
import { registerIntervalTask } from "../../core/scheduler.js";
import { getLogger } from "../../core/logger.js";
import { clippingCommands, clippingContextMenus } from "./commands.js";
import { handleClippingVoiceStateUpdate } from "./functions/emptyChannelWatch.js";
import { sweepExpiredVoiceClips } from "./functions/retentionSweep.js";
import { handleAutoRecordVoiceState } from "./functions/autoRecord.js";
import { wireRecordingPanel } from "./functions/panel.js";
import { setClippingClient } from "./functions/createClip.js";
import { resumeInterruptedRenders } from "./functions/clipRender.js";
import { isRecordingOptedOut } from "./functions/optouts.js";

const log = getLogger("clipping");

export const clippingPlugin = definePlugin({
  name: "clipping",
  configSchema: zClippingConfig,
  slashCommands: clippingCommands,
  contextMenuCommands: clippingContextMenus,
  onLoad: async ({ client }) => {
    setClippingClient(client);
    wireRecordingPanel();
    // Loads the opt-out set into memory before any audio arrives.
    isRecordingOptedOut("0");
    void resumeInterruptedRenders().catch((err) => log.error("Couldn't resume interrupted clip renders:", err));
    registerIntervalTask({
      id: "clipping:retention-sweep",
      intervalMs: 60 * 60_000,
      run: sweepExpiredVoiceClips,
    });
  },
  events: [
    {
      name: Events.VoiceStateUpdate,
      execute: async (_client, oldState: unknown, newState: unknown) => {
        handleClippingVoiceStateUpdate(oldState as VoiceState, newState as VoiceState);
        await handleAutoRecordVoiceState(oldState as VoiceState, newState as VoiceState);
      },
    },
  ],
});
