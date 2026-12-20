import type {
  ChatInputCommandInteraction,
  Client,
  Collection,
  GuildMember,
  Interaction,
  Message,
  MessageContextMenuCommandInteraction,
  UserContextMenuCommandInteraction,
} from "discord.js";
import type { ZodType } from "zod";
import type { GuildConfig } from "../config/schemas/guild.js";
import type { ConfigManager } from "../config/manager.js";
import type { Locale, Translator } from "../i18n/index.js";

export type EmojiKind = "success" | "error" | "neutral";

export type SlashCommandContext = {
  interaction: ChatInputCommandInteraction;
  guildConfig: GuildConfig;
  pluginConfig: Record<string, unknown>;
  client: Client;
  configManager: ConfigManager;
  ephemeral: boolean;
  /** The invoking member's personal language (default "en"), set via /language or the website. */
  locale: Locale;
  /** `t(key, fallbackEnglish, vars?)` bound to `locale` — use this instead of hardcoding English. */
  t: Translator;
};

export type SlashCommandDefinition = {
  data: {
    name: string;
    description: string;
    toJSON: () => unknown;
  };
  plugin: string;
  permission?: string;
  /**
   * A different `can_*` flag per subcommand (subcommand name → flag), for commands that group
   * what used to be separate commands (e.g. `/info user` keeps `can_userinfo`). A subcommand
   * listed here uses its own flag instead of `permission`.
   */
  subcommandPermissions?: Record<string, string>;
  manageServer?: boolean;
  discordPermissions?: bigint;
  /**
   * Set only on commands whose `data` also declares `UserInstall`/`BotDM`/`PrivateChannel`
   * support (see e.g. `/avatar`). Lets the dispatcher run the command outside a guild — with a
   * default `guildConfig`, no member, and none of the guild-only checks (plugin enabled, manage
   * server, `can_*` permission, Discord permission bitfield) — instead of refusing it as
   * server-only. Leave unset for anything that only makes sense in a server.
   */
  userInstallable?: boolean;
  execute: (ctx: SlashCommandContext) => Promise<void>;
};

export type ContextMenuCommandContext = {
  interaction: MessageContextMenuCommandInteraction | UserContextMenuCommandInteraction;
  guildConfig: GuildConfig;
  pluginConfig: Record<string, unknown>;
  client: Client;
  configManager: ConfigManager;
  locale: Locale;
  t: Translator;
};

export type ContextMenuCommandDefinition = {
  data: {
    name: string;
    toJSON: () => unknown;
  };
  plugin: string;
  permission?: string;
  manageServer?: boolean;
  discordPermissions?: bigint;
  /** See `SlashCommandDefinition.userInstallable` — same behavior for context-menu commands. */
  userInstallable?: boolean;
  execute: (ctx: ContextMenuCommandContext) => Promise<void>;
};

export type EventHandler = {
  name: string;
  once?: boolean;
  /** Activity tracking (stats, counts, rewards): skipped for servers with a tracking pause. */
  tracking?: boolean;
  execute: (client: Client, ...args: unknown[]) => Promise<void>;
};

export type DreamlinerPlugin = {
  name: string;
  configSchema?: ZodType;
  dependencies?: string[];
  slashCommands: SlashCommandDefinition[];
  contextMenuCommands?: ContextMenuCommandDefinition[];
  events?: EventHandler[];
  onLoad?: (ctx: PluginLoadContext) => Promise<void>;
};

export type PluginLoadContext = {
  client: Client;
  configManager: ConfigManager;
};

export type ButtonHandler = (
  interaction: Interaction,
  customId: string,
) => Promise<void>;

export type InteractionStore = {
  buttonHandlers: Collection<string, ButtonHandler>;
};

export type BotContext = {
  client: Client;
  configManager: ConfigManager;
  plugins: DreamlinerPlugin[];
  commands: Collection<string, SlashCommandDefinition>;
  contextMenuCommands: Collection<string, ContextMenuCommandDefinition>;
  interactionStore: InteractionStore;
};

export type ArchivedMessage = {
  id: string;
  authorId: string;
  authorTag: string;
  content: string;
  createdAt: string;
  attachments: string[];
};

export type LogFn = (guildId: string, message: string) => Promise<void>;

export type { GuildConfig, ChatInputCommandInteraction, MessageContextMenuCommandInteraction, GuildMember, Message };
