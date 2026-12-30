import type { Client, Guild, GuildMember, MessageCreateOptions, MessageEditOptions } from "discord.js";
import type { EmbedTone } from "../../../core/embeds.js";
import type { GuildConfig } from "../../../config/schemas/guild.js";
import type { SuggestionsConfig, SuggestionDisplayStatus } from "../../../config/schemas/suggestions.js";
import {
  buildSuggestionApproveLog,
  buildSuggestionCommentLog,
  buildSuggestionCreateLog,
  buildSuggestionDenyLog,
} from "../../../core/logging/format.js";
import { sendModerationLog, sendServerLog } from "../../../core/logging/send.js";
import { getLogger } from "../../../core/logger.js";
import { containerEdit, containerReply, pingComponent } from "../../../core/responses.js";
import { defaultTranslator, type Translator } from "../../../i18n/index.js";
import {
  addComment,
  countComments,
  createSuggestion,
  followSuggestion,
  getSuggestionById,
  getVoteTotals,
  listComments,
  listFollowers,
  type Suggestion,
  type SuggestionComment,
  updateSuggestion,
} from "./store.js";
import {
  buildSuggestionDmContainer,
  buildSuggestionEmbed,
  disabledQueueRow,
  displayStatusLabel,
  queueActionRow,
  resolveTextChannel,
  suggestionJumpRow,
  feedActionRows,
} from "./embeds.js";
import { attachedImageRef, copySuggestionImage, isAttachedImage, type SuggestionImageFile } from "./image.js";
import { closeSuggestionThread, startSuggestionThread } from "./thread.js";
import { autoGrantableRoleIds } from "../../../core/roles.js";

/** What a brand-new post should show for the suggestion's image: its own copy of an uploaded file
 *  (as `files` plus the stored `attachment://` reference), a plain legacy link, or nothing. */
async function imageForNewPost(
  client: Client,
  suggestion: Suggestion,
  copy?: SuggestionImageFile | null,
): Promise<{ files?: SuggestionImageFile[]; image?: null }> {
  if (!isAttachedImage(suggestion.attachmentUrl)) return {};
  const file = copy === undefined ? await copySuggestionImage(client, suggestion) : copy;
  return file ? { files: [file] } : { image: null };
}

async function tryDm(client: Client, userId: string, payload: MessageCreateOptions): Promise<void> {
  try {
    const user = await client.users.fetch(userId);
    await user.send(payload);
  } catch {
    // DMs closed
  }
}

/** DMs everyone watching a suggestion (author + followers, minus whoever just caused the
 *  update) a Components V2 container carrying the suggestion's own info, not a plain-text
 *  sentence, so a recipient can tell what was suggested and where without leaving their DMs. */
async function notifyWatchers(
  client: Client,
  guild: Guild,
  suggestion: Suggestion,
  config: SuggestionsConfig,
  title: string,
  tone: EmbedTone,
  extraField?: { label: string; value: string },
  actorId?: string,
): Promise<void> {
  if (!config.notify_author) return;
  const targets = new Set<string>([suggestion.authorId, ...(await listFollowers(suggestion.id))]);
  if (actorId) targets.delete(actorId);
  if (!targets.size) return;

  const container = buildSuggestionDmContainer({ client, guild, suggestion, title, tone, extraField });
  // A denied (or deleted) suggestion has no live post left to jump to.
  const jumpRow = suggestion.status === "denied" ? null : suggestionJumpRow(guild, suggestion);
  const payload = containerReply(container, false, jumpRow ? [jumpRow] : undefined);
  await Promise.all([...targets].map((id) => tryDm(client, id, payload)));
}

/** Every re-render of a suggestion post must carry its comments, or editing it (a vote, a
 *  status mark, an approval) would silently drop the "Comment #N" fields. */
async function loadCommentContext(
  suggestionId: number,
): Promise<{ comments: Awaited<ReturnType<typeof listComments>>; commentCount: number }> {
  const [comments, commentCount] = await Promise.all([listComments(suggestionId, 100), countComments(suggestionId)]);
  return { comments, commentCount };
}

async function maybeGrantRole(guild: Guild, userId: string, roleId?: string): Promise<void> {
  if (!roleId) return;
  const member = await guild.members.fetch(userId).catch(() => null);
  if (!member || member.roles.cache.has(roleId) || autoGrantableRoleIds(guild, [roleId]).length === 0) return;
  await member.roles.add(roleId).catch(() => null);
}

export async function submitSuggestion(options: {
  client: Client;
  guild: Guild;
  author: GuildMember;
  guildConfig: GuildConfig;
  config: SuggestionsConfig;
  content: string;
  /** A legacy image link. */
  attachmentUrl?: string | null;
  /** An image uploaded in the /suggest modal, posted as a file on the suggestion. */
  imageFile?: SuggestionImageFile | null;
  anonymous: boolean;
  t?: Translator;
}): Promise<{ suggestion: Suggestion; error?: string }> {
  const { client, guild, author, guildConfig, config, content, imageFile, anonymous, t = defaultTranslator } = options;
  const attachmentUrl = imageFile ? attachedImageRef(imageFile.name) : options.attachmentUrl;

  const status = config.mode === "autoapprove" ? "approved" : "awaiting_review";
  let suggestion = await createSuggestion({
    guildId: guild.id,
    authorId: author.id,
    content,
    attachmentUrl,
    anonymous: anonymous && config.anonymous,
    status,
  });

  await sendServerLog(
    client,
    guildConfig,
    buildSuggestionCreateLog({
      suggestionNumber: suggestion.suggestionNumber,
      author: { id: author.id, name: author.user.username, avatarUrl: author.user.displayAvatarURL({ size: 128 }) },
      content,
    }),
    {
      guildId: guild.id,
      eventType: "suggestion_create",
      payload: { suggestionId: suggestion.id },
      actorId: author.id,
      caseLogOverride: config.log_channel_id,
    },
  );

  if (status === "awaiting_review") {
    const channel = await resolveTextChannel(client, guild.id, config.review_channel_id);
    if (!channel) {
      return {
        suggestion,
        error: t("suggestions.error.reviewChannelMissing", "Review channel is not configured or inaccessible."),
      };
    }
    const embed = buildSuggestionEmbed({
      client,
      suggestion,
      config,
      titlePrefix: t("suggestions.titlePrefix.review", "Review"),
      t,
    });
    const payload = containerReply(embed, false, [queueActionRow(suggestion.id, t)]);
    const msg = await channel.send({
      ...payload,
      ...(imageFile ? { files: [imageFile] } : {}),
      components: config.review_ping_role
        ? [pingComponent(`<@&${config.review_ping_role}>`), ...payload.components!]
        : payload.components,
      allowedMentions: config.review_ping_role ? { roles: [config.review_ping_role] } : undefined,
    });
    suggestion =
      (await updateSuggestion(suggestion.id, {
        reviewChannelId: channel.id,
        reviewMessageId: msg.id,
      })) ?? suggestion;
    return { suggestion };
  }

  return postToFeed({ client, guild, config, suggestion, imageFile, t });
}

export async function postToFeed(options: {
  client: Client;
  guild: Guild;
  config: SuggestionsConfig;
  suggestion: Suggestion;
  /** The uploaded image when posting straight from /suggest; otherwise it's copied from the review post. */
  imageFile?: SuggestionImageFile | null;
  t?: Translator;
}): Promise<{ suggestion: Suggestion; error?: string }> {
  const { client, guild, config, suggestion: input, t = defaultTranslator } = options;
  const channel = await resolveTextChannel(client, guild.id, config.suggestions_channel_id);
  if (!channel) {
    return {
      suggestion: input,
      error: t("suggestions.error.suggestionsChannelMissing", "Suggestions channel is not configured or inaccessible."),
    };
  }

  let suggestion =
    (await updateSuggestion(input.id, { status: "approved", staffActorId: input.staffActorId })) ?? input;

  const votes = await getVoteTotals(suggestion.id);
  const { files, image } = await imageForNewPost(client, suggestion, options.imageFile ?? undefined);
  const embed = buildSuggestionEmbed({ client, suggestion, config, votes, ...(await loadCommentContext(suggestion.id)), image, t });
  const rows = feedActionRows(suggestion.id, config, votes, t);
  const feedPayload = containerReply(embed, false, rows);
  const msg = await channel.send({
    ...feedPayload,
    ...(files ? { files } : {}),
    components: config.feed_ping_role
      ? [pingComponent(`<@&${config.feed_ping_role}>`), ...feedPayload.components!]
      : feedPayload.components,
    allowedMentions: config.feed_ping_role ? { roles: [config.feed_ping_role] } : undefined,
  });

  suggestion =
    (await updateSuggestion(suggestion.id, {
      status: "approved",
      feedChannelId: channel.id,
      feedMessageId: msg.id,
    })) ?? suggestion;

  await startSuggestionThread(client, msg, suggestion, config);

  await maybeGrantRole(guild, suggestion.authorId, config.approved_role);
  await notifyWatchers(
    client,
    guild,
    suggestion,
    config,
    t("suggestions.dm.approvedTitle", "Suggestion approved"),
    "success",
    undefined,
    suggestion.staffActorId ?? undefined,
  );

  return { suggestion };
}

const log = getLogger("suggestions");

/**
 * Edits one of a suggestion's posts in place, by id: no fetch first, since fetching needs Read
 * Message History and a missing permission used to fail silently, leaving votes and comments saved
 * but never shown on the post. `render(safe)` builds the payload; if Discord rejects it, the error
 * is logged and the post is re-rendered "safe" (no image, no comments) so votes and status still
 * update. `edit` overrides how the edit is sent (a vote edits the clicked message through its
 * interaction, which needs no channel permissions at all).
 */
async function editSuggestionPost(
  client: Client,
  guildId: string,
  channelId: string | null,
  messageId: string | null,
  render: (safe: boolean) => MessageEditOptions,
  edit?: (payload: MessageEditOptions) => Promise<unknown>,
): Promise<boolean> {
  let send = edit;
  if (!send) {
    if (!channelId || !messageId) return false;
    const channel = await resolveTextChannel(client, guildId, channelId);
    if (!channel) return false;
    send = (payload) => channel.messages.edit(messageId, payload);
  }
  try {
    await send(render(false));
    return true;
  } catch (error) {
    log.warn(`Couldn't update suggestion post ${messageId ?? "(interaction)"}: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    await send(render(true));
    return true;
  } catch (error) {
    log.warn(`Couldn't update suggestion post ${messageId ?? "(interaction)"} even without image/comments: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/** Deletes one of a suggestion's posts by id (no fetch first, see editSuggestionPost). */
async function deleteSuggestionPost(client: Client, guildId: string, channelId: string | null, messageId: string | null): Promise<void> {
  if (!channelId || !messageId) return;
  const channel = await resolveTextChannel(client, guildId, channelId);
  await channel?.messages.delete(messageId).catch(() => null);
}

/** The feed post's payload: the full post, or (safe) one without its image and comments. */
async function feedPostPayload(
  client: Client,
  config: SuggestionsConfig,
  suggestion: Suggestion,
  t: Translator,
): Promise<(safe: boolean) => MessageEditOptions> {
  const [votes, commentContext] = await Promise.all([getVoteTotals(suggestion.id), loadCommentContext(suggestion.id)]);
  const components = suggestion.status === "approved" ? feedActionRows(suggestion.id, config, votes, t) : [];
  return (safe) =>
    containerEdit(
      buildSuggestionEmbed({
        client,
        suggestion,
        config,
        votes,
        commentCount: commentContext.commentCount,
        comments: safe ? [] : commentContext.comments,
        ...(safe ? { image: null } : {}),
        t,
      }),
      components,
    );
}

export async function refreshFeedMessage(
  client: Client,
  config: SuggestionsConfig,
  suggestion: Suggestion,
  t: Translator = defaultTranslator,
  /** Send the edit another way, e.g. through the vote button's own interaction. */
  edit?: (payload: MessageEditOptions) => Promise<unknown>,
): Promise<void> {
  if (!edit && (!suggestion.feedChannelId || !suggestion.feedMessageId)) return;
  const render = await feedPostPayload(client, config, suggestion, t);
  await editSuggestionPost(client, suggestion.guildId, suggestion.feedChannelId, suggestion.feedMessageId, render, edit);
}

/** After a new comment is added, re-render whichever of the suggestion's live posted messages
 *  currently exist — the public feed post once approved, and/or the review-queue post while
 *  still awaiting review — so the comment shows up as a new "Comment #N" field immediately
 *  instead of only being visible through `/suggestion info`. Denied/archived posts represent a
 *  closed suggestion and are left as they were. */
async function refreshMessagesWithComments(
  client: Client,
  config: SuggestionsConfig,
  suggestion: Suggestion,
  t: Translator,
): Promise<void> {
  if (suggestion.feedChannelId && suggestion.feedMessageId) {
    await refreshFeedMessage(client, config, suggestion, t);
  }

  if (suggestion.status === "awaiting_review" && suggestion.reviewChannelId && suggestion.reviewMessageId) {
    const { comments, commentCount } = await loadCommentContext(suggestion.id);
    await editSuggestionPost(client, suggestion.guildId, suggestion.reviewChannelId, suggestion.reviewMessageId, (safe) =>
      containerEdit(
        buildSuggestionEmbed({
          client,
          suggestion,
          config,
          commentCount,
          comments: safe ? [] : comments,
          ...(safe ? { image: null } : {}),
          titlePrefix: t("suggestions.titlePrefix.review", "Review"),
          t,
        }),
        [queueActionRow(suggestion.id, t)],
      ),
    );
  }
}

/** Re-renders a suggestion's live posts after something outside the normal flows changed what
 *  they show (e.g. a comment deleted from the dashboard), so Discord matches the database. */
export async function refreshSuggestionPosts(options: {
  client: Client;
  guild: Guild;
  config: SuggestionsConfig;
  suggestionId: number;
  t?: Translator;
}): Promise<void> {
  const suggestion = await getSuggestionById(options.suggestionId);
  if (!suggestion || suggestion.guildId !== options.guild.id) return;
  await refreshMessagesWithComments(options.client, options.config, suggestion, options.t ?? defaultTranslator);
}

export async function approveSuggestion(options: {
  client: Client;
  guild: Guild;
  guildConfig: GuildConfig;
  config: SuggestionsConfig;
  suggestionId: number;
  staffId: string;
  t?: Translator;
}): Promise<{ suggestion: Suggestion | null; error?: string }> {
  const { t = defaultTranslator } = options;
  const suggestion = await getSuggestionById(options.suggestionId);
  if (!suggestion || suggestion.guildId !== options.guild.id) {
    return { suggestion: null, error: t("suggestions.error.notFound", "Suggestion not found.") };
  }
  if (suggestion.status !== "awaiting_review") {
    return { suggestion, error: t("suggestions.error.notAwaitingReview", "This suggestion is not awaiting review.") };
  }
  // Check the feed first: approving without one would mark it approved and leave it stranded
  // (out of the review queue, but never posted anywhere).
  if (!(await resolveTextChannel(options.client, options.guild.id, options.config.suggestions_channel_id))) {
    return {
      suggestion,
      error: t(
        "suggestions.error.suggestionsChannelMissing",
        "Suggestions channel is not configured or inaccessible.",
      ),
    };
  }

  let updated =
    (await updateSuggestion(suggestion.id, { staffActorId: options.staffId, status: "approved" })) ??
    suggestion;

  await sendModerationLog(
    options.client,
    options.guildConfig,
    buildSuggestionApproveLog({
      suggestionNumber: updated.suggestionNumber,
      staff: { id: options.staffId },
      content: updated.content,
    }),
    {
      guildId: options.guild.id,
      eventType: "suggestion_approve",
      payload: { suggestionId: updated.id },
      actorId: options.staffId,
      targetId: updated.authorId,
      caseLogOverride: options.config.log_channel_id,
    },
  );

  if (suggestion.reviewChannelId && suggestion.reviewMessageId) {
    const context = await loadCommentContext(updated.id);
    await editSuggestionPost(options.client, suggestion.guildId, suggestion.reviewChannelId, suggestion.reviewMessageId, (safe) =>
      containerEdit(
        buildSuggestionEmbed({
          client: options.client,
          suggestion: updated,
          config: options.config,
          commentCount: context.commentCount,
          comments: safe ? [] : context.comments,
          ...(safe ? { image: null } : {}),
          titlePrefix: t("suggestions.status.approved", "Approved"),
          t,
        }),
        [disabledQueueRow(t)],
      ),
    );
  }

  const posted = await postToFeed({
    client: options.client,
    guild: options.guild,
    config: options.config,
    suggestion: updated,
    t,
  });
  return posted;
}

export async function denySuggestion(options: {
  client: Client;
  guild: Guild;
  guildConfig: GuildConfig;
  config: SuggestionsConfig;
  suggestionId: number;
  staffId: string;
  reason?: string | null;
  silent?: boolean;
  t?: Translator;
}): Promise<{ suggestion: Suggestion | null; error?: string }> {
  const { t = defaultTranslator } = options;
  const suggestion = await getSuggestionById(options.suggestionId);
  if (!suggestion || suggestion.guildId !== options.guild.id) {
    return { suggestion: null, error: t("suggestions.error.notFound", "Suggestion not found.") };
  }
  if (suggestion.status === "denied") {
    return { suggestion, error: t("suggestions.error.alreadyDenied", "This suggestion is already denied.") };
  }
  // Copy an uploaded image now: the feed post holding it may be deleted below.
  const deniedImage =
    !options.silent && options.config.denied_channel_id && isAttachedImage(suggestion.attachmentUrl)
      ? await copySuggestionImage(options.client, suggestion)
      : undefined;

  let updated =
    (await updateSuggestion(suggestion.id, {
      status: "denied",
      staffActorId: options.staffId,
      denialReason: options.reason?.trim() || null,
    })) ?? suggestion;

  await sendModerationLog(
    options.client,
    options.guildConfig,
    buildSuggestionDenyLog({
      suggestionNumber: updated.suggestionNumber,
      staff: { id: options.staffId },
      content: updated.content,
      reason: options.reason,
    }),
    {
      guildId: options.guild.id,
      eventType: "suggestion_deny",
      payload: { suggestionId: updated.id },
      actorId: options.staffId,
      targetId: updated.authorId,
      caseLogOverride: options.config.log_channel_id,
    },
  );

  if (suggestion.reviewChannelId && suggestion.reviewMessageId) {
    const context = await loadCommentContext(updated.id);
    await editSuggestionPost(options.client, suggestion.guildId, suggestion.reviewChannelId, suggestion.reviewMessageId, (safe) =>
      containerEdit(
        buildSuggestionEmbed({
          client: options.client,
          suggestion: updated,
          config: options.config,
          commentCount: context.commentCount,
          comments: safe ? [] : context.comments,
          ...(safe ? { image: null } : {}),
          titlePrefix: t("suggestions.status.denied", "Denied"),
          t,
        }),
        [disabledQueueRow(t)],
      ),
    );
  }

  if (suggestion.feedChannelId && suggestion.feedMessageId) {
    // Its discussion thread outlives the feed post: lock it so the conversation stays readable.
    await closeSuggestionThread(options.client, suggestion.guildId, suggestion.feedChannelId, suggestion.feedMessageId, "lock");
    await deleteSuggestionPost(options.client, suggestion.guildId, suggestion.feedChannelId, suggestion.feedMessageId);
    updated =
      (await updateSuggestion(updated.id, { feedChannelId: null, feedMessageId: null })) ?? updated;
  }

  if (!options.silent) {
    const deniedChannel = await resolveTextChannel(options.client, options.guild.id, options.config.denied_channel_id);
    if (deniedChannel) {
      const embed = buildSuggestionEmbed({
        client: options.client,
        suggestion: updated,
        config: options.config,
        ...(await loadCommentContext(updated.id)),
        titlePrefix: t("suggestions.status.denied", "Denied"),
        t,
        ...(isAttachedImage(updated.attachmentUrl) && !deniedImage ? { image: null } : {}),
      });
      const msg = await deniedChannel.send({ ...containerReply(embed), ...(deniedImage ? { files: [deniedImage] } : {}) });
      updated =
        (await updateSuggestion(updated.id, {
          deniedChannelId: deniedChannel.id,
          deniedMessageId: msg.id,
        })) ?? updated;
    }

    await notifyWatchers(
      options.client,
      options.guild,
      updated,
      options.config,
      t("suggestions.dm.deniedTitle", "Suggestion denied"),
      "error",
      options.reason?.trim()
        ? { label: t("suggestions.field.reason", "Reason"), value: options.reason.trim() }
        : undefined,
      options.staffId,
    );
  }

  return { suggestion: updated };
}

export async function markSuggestion(options: {
  client: Client;
  guild: Guild;
  config: SuggestionsConfig;
  suggestionId: number;
  staffId: string;
  displayStatus: SuggestionDisplayStatus;
  t?: Translator;
}): Promise<{ suggestion: Suggestion | null; error?: string }> {
  const { t = defaultTranslator } = options;
  const suggestion = await getSuggestionById(options.suggestionId);
  if (!suggestion || suggestion.guildId !== options.guild.id) {
    return { suggestion: null, error: t("suggestions.error.notFound", "Suggestion not found.") };
  }
  if (suggestion.status !== "approved") {
    return { suggestion, error: t("suggestions.error.onlyApprovedCanBeMarked", "Only approved suggestions can be marked.") };
  }

  let updated =
    (await updateSuggestion(suggestion.id, {
      displayStatus: options.displayStatus,
      staffActorId: options.staffId,
      implementedAt: options.displayStatus === "implemented" ? new Date() : suggestion.implementedAt,
    })) ?? suggestion;

  if (options.displayStatus === "implemented") {
    await maybeGrantRole(options.guild, suggestion.authorId, options.config.implemented_role);
    // Activity Rewards' "suggestions implemented" milestones (roles only). Guarded: never blocks.
    void import("../../activity_rewards/functions/contributions.js")
      .then(({ onContributionChanged }) => onContributionChanged(options.guild, suggestion.authorId))
      .catch(() => null);
    const archive = await resolveTextChannel(options.client, options.guild.id, options.config.archive_channel_id);
    if (archive) {
      const votes = await getVoteTotals(updated.id);
      const { files, image } = await imageForNewPost(options.client, updated);
      const embed = buildSuggestionEmbed({
        client: options.client,
        suggestion: updated,
        config: options.config,
        votes,
        ...(await loadCommentContext(updated.id)),
        titlePrefix: t("suggestions.titlePrefix.implemented", "Implemented"),
        image,
        t,
      });
      const msg = await archive.send({ ...containerReply(embed), ...(files ? { files } : {}) });
      updated =
        (await updateSuggestion(updated.id, {
          archiveChannelId: archive.id,
          archiveMessageId: msg.id,
        })) ?? updated;
    }
  }

  await refreshFeedMessage(options.client, options.config, updated, t);
  await notifyWatchers(
    options.client,
    options.guild,
    updated,
    options.config,
    t("suggestions.dm.markedTitle", "Suggestion status updated"),
    options.displayStatus === "implemented" ? "success" : "neutral",
    { label: t("suggestions.field.status", "Status"), value: displayStatusLabel(t, options.displayStatus) },
    options.staffId,
  );

  return { suggestion: updated };
}

export async function deleteSuggestion(options: {
  client: Client;
  guild: Guild;
  config: SuggestionsConfig;
  suggestionId: number;
  staffId: string;
  silent?: boolean;
  t?: Translator;
}): Promise<{ suggestion: Suggestion | null; error?: string }> {
  const { t = defaultTranslator } = options;
  const suggestion = await getSuggestionById(options.suggestionId);
  if (!suggestion || suggestion.guildId !== options.guild.id) {
    return { suggestion: null, error: t("suggestions.error.notFound", "Suggestion not found.") };
  }

  await closeSuggestionThread(options.client, suggestion.guildId, suggestion.feedChannelId, suggestion.feedMessageId, "delete");
  for (const [channelId, messageId] of [
    [suggestion.feedChannelId, suggestion.feedMessageId],
    [suggestion.reviewChannelId, suggestion.reviewMessageId],
    [suggestion.deniedChannelId, suggestion.deniedMessageId],
  ] as const) {
    await deleteSuggestionPost(options.client, suggestion.guildId, channelId, messageId);
  }

  const deletedLabel = t("suggestions.deletedLabel", "Deleted");
  const updated =
    (await updateSuggestion(suggestion.id, {
      status: "denied",
      staffActorId: options.staffId,
      denialReason: options.silent ? deletedLabel : suggestion.denialReason ?? deletedLabel,
      feedChannelId: null,
      feedMessageId: null,
      reviewMessageId: null,
    })) ?? suggestion;

  if (!options.silent) {
    await notifyWatchers(
      options.client,
      options.guild,
      updated,
      options.config,
      t("suggestions.dm.deletedTitle", "Suggestion deleted"),
      "error",
      undefined,
      options.staffId,
    );
  }

  return { suggestion: updated };
}

export async function addSuggestionComment(options: {
  client: Client;
  guild: Guild;
  guildConfig: GuildConfig;
  config: SuggestionsConfig;
  suggestionId: number;
  authorId: string;
  authorName: string;
  authorAvatarUrl?: string;
  content: string;
  anonymous: boolean;
  t?: Translator;
}): Promise<{ comment: SuggestionComment; suggestion: Suggestion } | { error: string }> {
  const { t = defaultTranslator } = options;
  const suggestion = await getSuggestionById(options.suggestionId);
  if (!suggestion || suggestion.guildId !== options.guild.id) {
    return { error: t("suggestions.error.notFound", "Suggestion not found.") };
  }

  const content = options.content.trim();
  if (!content) {
    return { error: t("suggestions.error.emptyComment", "Comment can't be empty.") };
  }

  const comment = await addComment({
    suggestionId: suggestion.id,
    authorId: options.authorId,
    content,
    anonymous: options.anonymous && options.config.anonymous,
  });

  await refreshMessagesWithComments(options.client, options.config, suggestion, t);

  await sendServerLog(
    options.client,
    options.guildConfig,
    buildSuggestionCommentLog({
      suggestionNumber: suggestion.suggestionNumber,
      author: { id: options.authorId, name: options.authorName, avatarUrl: options.authorAvatarUrl },
      content,
    }),
    {
      guildId: options.guild.id,
      eventType: "suggestion_comment",
      actorId: options.authorId,
      targetId: suggestion.authorId,
      caseLogOverride: options.config.log_channel_id,
    },
  );

  const commenterLabel = comment.anonymous ? t("suggestions.anonymous", "Anonymous") : `<@${options.authorId}>`;
  await notifyWatchers(
    options.client,
    options.guild,
    suggestion,
    options.config,
    t("suggestions.dm.commentTitle", "New comment on your suggestion"),
    "neutral",
    { label: t("suggestions.field.comment", "Comment"), value: `**${commenterLabel}**\n${content}` },
    options.authorId,
  );

  return { comment, suggestion };
}

export async function autoFollowOnUpvote(
  config: SuggestionsConfig,
  suggestionId: number,
  userId: string,
): Promise<void> {
  if (!config.follow_on_upvote) return;
  await followSuggestion(suggestionId, userId);
}
