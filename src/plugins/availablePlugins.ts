import type { DreamlinerPlugin } from "../core/types.js";
import { configPlugin } from "../plugins/config/index.js";
import { utilityPlugin } from "../plugins/utility/index.js";
import { infractionPlugin } from "../plugins/infraction/index.js";
import { autorolePlugin } from "../plugins/autorole/index.js";
import { memberIdentityPlugin } from "../plugins/member_identity/index.js";
import { translationPlugin } from "../plugins/translation/index.js";
import { starboardPlugin } from "../plugins/starboard/index.js";
import { logsPlugin } from "../plugins/logs/index.js";
import { automodPlugin } from "../plugins/automod/index.js";
import { impersonationPlugin } from "../plugins/impersonation/index.js";
import { incidentResponsePlugin } from "../plugins/incident_response/index.js";
import { raidMeshPlugin } from "../plugins/raid_mesh/index.js";
import { persistPlugin } from "../plugins/persist/index.js";
import { slowmodePlugin } from "../plugins/slowmode/index.js";
import { nameHistoryPlugin } from "../plugins/name_history/index.js";
import { usernameSaverPlugin } from "../plugins/username_saver/index.js";
import { locateUserPlugin } from "../plugins/locate_user/index.js";
import { statsPlugin } from "../plugins/stats/index.js";
import { rolesPlugin } from "../plugins/roles/index.js";
import { reactionRolesPlugin } from "../plugins/reaction_roles/index.js";
import { rolePanelsPlugin } from "../plugins/role_panels/index.js";
import { roleButtonsPlugin } from "../plugins/role_buttons/index.js";
import { welcomeMessagePlugin } from "../plugins/welcome_message/index.js";
import { autodeletePlugin } from "../plugins/autodelete/index.js";
import { boosterRolesPlugin } from "../plugins/booster_roles/index.js";
import { autoreactionsPlugin } from "../plugins/autoreactions/index.js";
import { autorepliesPlugin } from "../plugins/autoreplies/index.js";
import { autothreadsPlugin } from "../plugins/autothreads/index.js";
import { remindersPlugin } from "../plugins/reminders/index.js";
import { countersPlugin } from "../plugins/counters/index.js";
import { countingPlugin } from "../plugins/counting/index.js";
import { companionChannelsPlugin } from "../plugins/companion_channels/index.js";
import { dreamCommandsPlugin } from "../plugins/dream_commands/index.js";
import { botCustomisationPlugin } from "../plugins/bot_customisation/index.js";
import { reviewsPlugin } from "../plugins/reviews/index.js";
import { suggestionsPlugin } from "../plugins/suggestions/index.js";
import { scamProtectPlugin } from "../plugins/scam_protect/index.js";
import { passportPlugin } from "../plugins/passport/index.js";
import { ticketsPlugin } from "../plugins/tickets/index.js";
import { giveawaysPlugin } from "../plugins/giveaways/index.js";
import { quizzesPlugin } from "../plugins/quizzes/index.js";
import { socialPlugin } from "../plugins/social/index.js";
import { blueskyPlugin } from "../plugins/bluesky/index.js";
import { imagesPlugin } from "../plugins/images/index.js";
import { activityRewardsPlugin } from "../plugins/activity_rewards/index.js";
import { inviteTrackerPlugin } from "../plugins/invite_tracker/index.js";
import { teamControlPlugin } from "../plugins/team_control/index.js";
import { messageKitsPlugin } from "../plugins/message_kits/index.js";
import { birthdaysPlugin } from "../plugins/birthdays/index.js";
import { applicationsPlugin } from "../plugins/applications/index.js";
import { appealsPlugin } from "../plugins/appeals/index.js";
import { connectionsPlugin } from "../plugins/connections/index.js";
import { consistencyPlugin } from "../plugins/consistency/index.js";
import { quarantinePlugin } from "../plugins/quarantine/index.js";
import { charactersPlugin } from "../plugins/characters/index.js";
import { ttsPlugin } from "../plugins/tts/index.js";
import { clippingPlugin } from "../plugins/clipping/index.js";
import { musicPlugin } from "../plugins/music/index.js";
import { languagePlugin } from "../plugins/language/index.js";

export const availablePlugins: DreamlinerPlugin[] = [
  configPlugin,
  utilityPlugin,
  infractionPlugin,
  autorolePlugin,
  memberIdentityPlugin,
  translationPlugin,
  starboardPlugin,
  logsPlugin,
  automodPlugin,
  impersonationPlugin,
  incidentResponsePlugin,
  raidMeshPlugin,
  scamProtectPlugin,
  passportPlugin,
  persistPlugin,
  slowmodePlugin,
  nameHistoryPlugin,
  usernameSaverPlugin,
  locateUserPlugin,
  statsPlugin,
  rolesPlugin,
  reactionRolesPlugin,
  rolePanelsPlugin,
  roleButtonsPlugin,
  welcomeMessagePlugin,
  autodeletePlugin,
  boosterRolesPlugin,
  autoreactionsPlugin,
  autorepliesPlugin,
  autothreadsPlugin,
  remindersPlugin,
  countersPlugin,
  countingPlugin,
  companionChannelsPlugin,
  dreamCommandsPlugin,
  botCustomisationPlugin,
  reviewsPlugin,
  suggestionsPlugin,
  ticketsPlugin,
  giveawaysPlugin,
  quizzesPlugin,
  socialPlugin,
  blueskyPlugin,
  imagesPlugin,
  activityRewardsPlugin,
  inviteTrackerPlugin,
  teamControlPlugin,
  messageKitsPlugin,
  birthdaysPlugin,
  applicationsPlugin,
  appealsPlugin,
  quarantinePlugin,
  consistencyPlugin,
  connectionsPlugin,
  charactersPlugin,
  ttsPlugin,
  clippingPlugin,
  musicPlugin,
  languagePlugin,
];

export function getAllSlashCommands() {
  return availablePlugins.flatMap((p) => p.slashCommands);
}
