import { definePlugin } from "../../core/plugin.js";
import { zConsistencyConfig } from "../../config/schemas/consistency.js";
import { setConsistencyClient } from "./functions/live.js";

/** Compares moderation decisions with each other. Its one command is `/infraction similar`. */
export const consistencyPlugin = definePlugin({
  name: "consistency",
  configSchema: zConsistencyConfig,
  slashCommands: [],
  onLoad: async ({ client }) => setConsistencyClient(client),
});
