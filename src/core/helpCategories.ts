/**
 * Shared help / website category definitions.
 * `/help` command categories and the website editor sidebar both use this.
 */

export type HelpInclude = {
  plugin: string;
  /** When set, only these top-level slash command names (or aliases) belong here. */
  roots?: string[];
};

export type HelpCategory = {
  id: string;
  label: string;
  blurb: string;
  include: HelpInclude[];
};

/** Categories shown by the Discord `/help` command. */
export const HELP_CATEGORIES: HelpCategory[] = [
  {
    id: "mod",
    label: "Moderation",
    blurb: "Warns, mutes, bans, and cleanup.",
    include: [
      { plugin: "infractions" },
      { plugin: "appeals" },
      { plugin: "quarantine" },
      { plugin: "team_control" },
      { plugin: "slowmode" },
      { plugin: "utility", roots: ["clean", "bansearch"] },
    ],
  },
  {
    id: "protect",
    label: "Protection",
    blurb: "Filters, scam traps, sticky messages, and auto-clear.",
    include: [
      { plugin: "automod" },
      { plugin: "impersonation" },
      { plugin: "incident_response" },
      { plugin: "raid_mesh" },
      { plugin: "scam_protect" },
      { plugin: "passport" },
      { plugin: "persist" },
      { plugin: "autodelete" },
    ],
  },
  {
    id: "roles",
    label: "Role management",
    blurb: "Staff role assign, autorole, and identity restore.",
    include: [
      { plugin: "roles" },
      { plugin: "autorole" },
    ],
  },
  {
    id: "self_roles",
    label: "Self-serve roles",
    blurb: "Dashboard-managed role panels and self-serve role menus members can claim.",
    include: [{ plugin: "role_panels" }],
  },
  {
    id: "info",
    label: "Lookups",
    blurb: "Inspect users, channels, roles, messages, and history.",
    include: [
      {
        plugin: "utility",
        roots: [
          // /info holds the lookups: user, server, channel, message, invite, role, emoji, snowflake.
          "info",
          "rolelist",
          "level",
          "watchdog",
          "context",
          "source",
          "avatar",
          "time",
        ],
      },
      { plugin: "locate_user" },
      { plugin: "name_history" },
    ],
  },
  {
    id: "engage",
    label: "Engagement",
    blurb: "Welcomes, activity rewards, companion voice channels, and starboard.",
    include: [
      { plugin: "welcome_message" },
      { plugin: "activity_rewards" },
      { plugin: "invite_tracker" },
      { plugin: "companion_channels" },
      { plugin: "tts" },
      { plugin: "clipping" },
      { plugin: "music" },
    ],
  },
  {
    id: "respond",
    label: "Auto responses",
    blurb: "Replies, threads, reactions, and translation.",
    include: [
      { plugin: "autoreplies" },
      { plugin: "autothreads" },
      { plugin: "autoreactions" },
      { plugin: "translation" },
    ],
  },
  {
    id: "schedule",
    label: "Scheduling",
    blurb: "Reminders and live counters.",
    include: [
      { plugin: "reminders" },
      { plugin: "counters" },
    ],
  },
  {
    id: "custom",
    label: "Customization",
    blurb: "Custom commands, messages and connections to other systems, built visually on the dashboard.",
    include: [
      { plugin: "dream_commands" },
      { plugin: "message_kits" },
    ],
  },
  {
    id: "social",
    label: "Social",
    blurb: "Live notifications when your favorite creators post.",
    include: [{ plugin: "social" }, { plugin: "bluesky" }],
  },
  {
    id: "tools",
    label: "Utilities",
    blurb: "Search, voice helpers, and everyday utilities.",
    include: [
      {
        plugin: "utility",
        roots: ["search", "voice", "nickname", "jumbo", "stealemoji", "ping", "about", "help", "reload", "vote"],
      },
      { plugin: "stats" },
      { plugin: "booster_roles" },
    ],
  },
  {
    id: "feedback",
    label: "Feedback",
    blurb: "Server reviews and community suggestions.",
    include: [{ plugin: "reviews" }, { plugin: "suggestions" }],
  },
  {
    id: "fun",
    label: "Fun",
    blurb: "Games and light server extras: counting channels, giveaways, quizzes and live trivia, birthdays, images, and AI characters.",
    include: [
      { plugin: "counting" },
      { plugin: "giveaways" },
      { plugin: "quizzes" },
      { plugin: "birthdays" },
      { plugin: "images" },
      { plugin: "characters" },
    ],
  },
  {
    id: "support",
    label: "Support",
    blurb: "Ticket panels, staff claiming, transcripts, and support automation.",
    include: [{ plugin: "tickets" }],
  },
  {
    id: "config",
    label: "Configuration",
    blurb: "Permissions and server configuration commands.",
    include: [{ plugin: "config" }],
  },
];

export type EditorPluginMeta = {
  key: string;
  name: string;
  description: string;
};

export type EditorPluginCategory = {
  id: string;
  label: string;
  description: string;
  plugins: EditorPluginMeta[];
};

/** Display name/description per plugin — also used by the permission catalog to group Dreamliner Role grants by plugin. */
export const PLUGIN_DISPLAY: Record<string, EditorPluginMeta> = {
  utility: {
    key: "utility",
    name: "Utility",
    description: "Search, info, clean, voice tools, trading cards, and more.",
  },
  infractions: {
    key: "infractions",
    name: "Infractions",
    description: "Warn, mute, kick, ban, and case management.",
  },
  automod: {
    key: "automod",
    name: "Automod",
    description: "Content filters, spam detection, and escalation ladders.",
  },
  impersonation: {
    key: "impersonation",
    name: "Impersonation Detection",
    description: "Flags members whose name or avatar closely matches a protected role holder or watchlist entry.",
  },
  raid_mesh: {
    key: "raid_mesh",
    name: "Raid Defense Mesh",
    description: "Link with other servers to share raid alerts, naming the accounts involved, when either side's raid detector trips.",
  },
  incident_response: {
    key: "incident_response",
    name: "Incident Response",
    description:
      "Correlates Automod, Raid, Impersonation, and Scam Protect signals (plus its own server-nuke detectors) into scored Incidents, with an opt-in escalating response per severity.",
  },
  scam_protect: {
    key: "scam_protect",
    name: "Scam Protect",
    description: "Honeypot channel that softbans anyone who posts in it.",
  },
  passport: {
    key: "passport",
    name: "Passport",
    description: "Web-gated member verification with Discord login and a human check.",
  },
  persist: { key: "persist", name: "Persist", description: "Dashboard sticky messages that stay at the bottom of a channel." },
  slowmode: {
    key: "slowmode",
    name: "Slowmode",
    description: "Per-channel and individual slowmode.",
  },
  roles: { key: "roles", name: "Roles", description: "Give, remove, and list roles, plus if-then role rules." },
  reaction_roles: {
    key: "reaction_roles",
    name: "Reaction roles",
    description: "React to claim a role.",
  },
  role_buttons: {
    key: "role_buttons",
    name: "Role buttons",
    description: "Button-based role assignment.",
  },
  role_panels: {
    key: "role_panels",
    name: "Role panels",
    description: "Dashboard-managed reaction/button role panels, with full embed customisation and a live preview.",
  },
  autorole: {
    key: "autorole",
    name: "Autorole",
    description: "Auto-assign roles on join for humans and bots.",
  },
  member_identity: {
    key: "member_identity",
    name: "Member identity",
    description: "Save nickname, roles, and timeout when members leave, and reapply chosen parts on rejoin.",
  },
  welcome_message: {
    key: "welcome_message",
    name: "Welcomer",
    description: "Join, leave, and DM welcomes with embeds and image cards.",
  },
  autodelete: {
    key: "autodelete",
    name: "Autodelete",
    description: "Dashboard-managed auto-clear: messages in a channel are deleted after a delay you set.",
  },
  autoreactions: {
    key: "autoreactions",
    name: "Autoreactions",
    description: "Auto-react to matching messages.",
  },
  autoreplies: {
    key: "autoreplies",
    name: "Autoreplies",
    description: "Auto-reply to matching messages.",
  },
  autothreads: {
    key: "autothreads",
    name: "Autothreads",
    description: "Start a thread on matching messages.",
  },
  translation: {
    key: "translation",
    name: "Translation",
    description: "Translate messages and auto-flag non-default languages.",
  },
  reminders: { key: "reminders", name: "Reminders", description: "Personal reminders." },
  counters: { key: "counters", name: "Counters", description: "Live counters." },
  counting: {
    key: "counting",
    name: "Counting",
    description: "A fun counting game for your server. Members count up together one message at a time, with milestones to celebrate, custom messages and reactions, and full control over who's allowed to play.",
  },
  companion_channels: {
    key: "companion_channels",
    name: "Companion channels",
    description: "Join-to-create temporary voice rooms with owner controls.",
  },
  name_history: {
    key: "name_history",
    name: "Name history",
    description: "Track nickname and username changes.",
  },
  username_saver: {
    key: "username_saver",
    name: "Username saver",
    description: "Persist username history.",
  },
  locate_user: {
    key: "locate_user",
    name: "Locate user",
    description: "Find where a member is, and when they were last seen.",
  },
  stats: { key: "stats", name: "Stats", description: "Server, user, and channel stats." },
  dream_commands: {
    key: "dream_commands",
    name: "Commands",
    description: "Custom slash commands built visually on the dashboard.",
  },
  bot_customisation: {
    key: "bot_customisation",
    name: "Custom Branding",
    description: "Per-server bot avatar, banner, nickname, and bio.",
  },
  birthdays: {
    key: "birthdays",
    name: "Birthdays",
    description:
      "Members set their birthday with /birthday, and the server celebrates it with an announcement, a birthday role, a DM, wish buttons and more.",
  },
  activity_rewards: {
    key: "activity_rewards",
    name: "Activity Rewards",
    description:
      "Reward members with roles and announcements when they hit message or voice-time milestones, with per-milestone channels and messages.",
  },
  team_control: {
    key: "team_control",
    name: "Team Control",
    description:
      "Run your staff team: a rank ladder, shifts and a live roster, leave requests, promotions and discipline, activity quotas, profiles, feedback and onboarding.",
  },
  message_kits: {
    key: "message_kits",
    name: "Message Kits",
    description:
      "Design messages on the dashboard (embeds or Components V2 layouts with buttons, menus, forms and role actions), send them as Dreamliner or a custom identity, schedule them, and update every sent copy in one click.",
  },
  invite_tracker: {
    key: "invite_tracker",
    name: "Invite Tracker",
    description:
      "See who invited whom, with fake and rejoin detection, a leaderboard, tracked links that give roles, join and leave messages, analytics and raid pausing.",
  },
  starboard: {
    key: "starboard",
    name: "Starboard",
    description: "Highlight highly reacted messages.",
  },
  reviews: {
    key: "reviews",
    name: "Reviews",
    description: "Collect star ratings and written feedback about your server.",
  },
  suggestions: {
    key: "suggestions",
    name: "Suggestions",
    description: "Community suggestions with staff review, voting, and statuses.",
  },
  appeals: {
    key: "appeals",
    name: "Appeals",
    description:
      "An appeals page where punished members (even banned ones) can ask for an infraction to be reviewed, with custom forms, a staff review channel, and approvals that lift the punishment.",
  },
  quarantine: {
    key: "quarantine",
    name: "Quarantine",
    description:
      "Hides the server from a member while staff review them: they get a private channel, staff get a review post, and Automod and other protection can send people there on their own.",
  },
  consistency: {
    key: "consistency",
    name: "Consistency",
    description:
      "Compares every moderation decision with how similar cases were handled, so you can see whether people are treated the same whoever deals with them. Includes a penalty guide, cases that stand out, and each moderator's figures.",
  },
  connections: {
    key: "connections",
    name: "Connections",
    description:
      "Private web addresses your own servers, smart home, cameras and tools can send to. What arrives shows in a channel, as new messages or one that keeps updating, and Dreamliner can say when something goes quiet.",
  },
  applications: {
    key: "applications",
    name: "Forms",
    description:
      "Build any kind of form: applications, event RSVPs, questionnaires, polls, feedback, reports and sign-ups. Members fill them in from a post in any channel, and you review responses, see results and export them in Discord or on the dashboard.",
  },
  tickets: {
    key: "tickets",
    name: "Tickets",
    description: "Support ticket panels, categories, staff claiming, and transcripts.",
  },
  giveaways: {
    key: "giveaways",
    name: "Giveaways",
    description:
      "Giveaways with a live entry count, entry requirements (roles, account and server age, messages, Passport), bonus entries, several winners, a claim window, scheduled and repeating giveaways, and a verifiable draw. Start, edit, extend, pause, end or reroll from Discord or the dashboard.",
  },
  quizzes: {
    key: "quizzes",
    name: "Quizzes",
    description:
      "Build graded and personality quizzes on the dashboard, post them with a Start button, and members play privately with timers, streaks and instant feedback. Scores, leaderboards, role rewards, per-question analytics, and live trivia games with speed points and a podium.",
  },
  images: {
    key: "images",
    name: "Images",
    description: "Random anime, Blåhaj, and animal images (cats, dogs, foxes, ducks, capybaras, birds) with /image, plus daily image drops into any channel.",
  },
  social: {
    key: "social",
    name: "Social Notifications",
    description: "YouTube, Twitch, RSS, Steam updates, game newswires, GitHub releases and status pages, posted to your channels with fully customisable messages.",
  },
  bluesky: {
    key: "bluesky",
    name: "Bluesky",
    description:
      "Real-time Bluesky post notifications with Like and Repost buttons. Members connect their Bluesky account to like posts with a 💙 reaction and follow people from Discord.",
  },
  tts: {
    key: "tts",
    name: "Text-to-speech",
    description: "Speak text aloud in a voice channel with /tts, powered by local Piper text-to-speech.",
  },
  clipping: {
    key: "clipping",
    name: "Clipping",
    description: "Record voice channel activity and export shareable clips with /clipping and /clip.",
  },
  music: {
    key: "music",
    name: "Music",
    description:
      "Search for songs or paste a link to play music in voice, with queues, DJ roles, vote-skip, filters, and saved playlists.",
  },
  characters: {
    key: "characters",
    name: "Characters",
    description:
      "AI roleplay characters for your server, each with its own name, avatar, personality and mentionable role. Members talk to them by @mentioning, replying, saying their name, or in their own channel.",
  },
  booster_roles: {
    key: "booster_roles",
    name: "Booster Roles",
    description: "Reward server boosters with roles based on how long they've been boosting or how many boosts they've given.",
  },
};

/**
 * Primary category for each guild-config plugin, aligned with `/help` categories.
 * Plugins that appear under multiple help sections (e.g. utility) get one home here.
 * Extras without slash-help entries are placed next to the closest help category.
 */
const PLUGIN_PRIMARY_CATEGORY: Record<string, string> = {
  infractions: "mod",
  appeals: "mod",
  quarantine: "mod",
  consistency: "mod",
  team_control: "mod",
  slowmode: "mod",
  automod: "protect",
  impersonation: "protect",
  incident_response: "protect",
  raid_mesh: "protect",
  scam_protect: "protect",
  passport: "protect",
  persist: "protect",
  autodelete: "protect",
  roles: "roles",
  autorole: "roles",
  member_identity: "roles",
  reaction_roles: "self_roles",
  role_buttons: "self_roles",
  role_panels: "self_roles",
  locate_user: "info",
  name_history: "info",
  username_saver: "info",
  welcome_message: "engage",
  activity_rewards: "engage",
  invite_tracker: "engage",
  companion_channels: "engage",
  starboard: "engage",
  tts: "engage",
  clipping: "engage",
  music: "engage",
  autoreplies: "respond",
  autothreads: "respond",
  autoreactions: "respond",
  translation: "respond",
  reminders: "schedule",
  counters: "schedule",
  dream_commands: "custom",
  message_kits: "custom",
  connections: "custom",
  utility: "tools",
  stats: "tools",
  booster_roles: "tools",
  bot_customisation: "tools",
  reviews: "feedback",
  suggestions: "feedback",
  tickets: "support",
  applications: "support",
  counting: "fun",
  giveaways: "fun",
  quizzes: "fun",
  birthdays: "fun",
  images: "fun",
  characters: "fun",
  social: "social",
  bluesky: "social",
};

/** Plugin categories for the website config editor (and schema meta), matching `/help` labels. */
export function getEditorPluginCategories(): EditorPluginCategory[] {
  const byCategory = new Map<string, EditorPluginMeta[]>();

  for (const [pluginKey, categoryId] of Object.entries(PLUGIN_PRIMARY_CATEGORY)) {
    const display = PLUGIN_DISPLAY[pluginKey];
    if (!display) continue;
    const list = byCategory.get(categoryId) ?? [];
    list.push(display);
    byCategory.set(categoryId, list);
  }

  return HELP_CATEGORIES.filter((category) => category.id !== "config")
    .map((category) => ({
      id: category.id,
      label: category.label,
      description: category.blurb,
      plugins: (byCategory.get(category.id) ?? []).filter(
        (plugin) => !["bot_customisation", "reaction_roles", "role_buttons"].includes(plugin.key),
      ),
    }))
    .filter((category) => category.plugins.length > 0);
}

/** A plugin's name as members see it ("Activity Rewards", not "activity_rewards"). */
export function pluginDisplayName(key: string): string {
  return PLUGIN_DISPLAY[key]?.name ?? key.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}
