import PluginService from '../../core/service/PluginService';
import { scopes as knownScopes } from './TwitchConstants';

export type TwitchAccount = 'broadcaster' | 'bot';

export interface RequiredPermission {
  account: TwitchAccount;
  /** Any one of these satisfies it. The first is the one asked for when none is granted. */
  anyOf: string[];
  neededBy: string;
  reason: string;
}

/** What the module's own features need, whatever else is installed. */
const BASE: RequiredPermission[] = [
  ['bot', 'chat:read', 'Read chat'],
  ['bot', 'chat:edit', 'Send chat messages'],
  ['broadcaster', 'moderator:manage:shoutouts', 'Shoutouts'],
  ['broadcaster', 'moderator:manage:banned_users', 'Ban, timeout and unban'],
  ['broadcaster', 'moderator:manage:chat_messages', 'Delete chat messages'],
  ['broadcaster', 'channel:manage:redemptions', 'Channel point rewards and queue'],
].map(([account, scope, reason]) => ({
  account: account as TwitchAccount,
  anyOf: [scope],
  neededBy: 'Twitch module',
  reason,
}));

const readOrManage = (name: string) => [`moderator:read:${name}`, `moderator:manage:${name}`];
const redemptions = ['channel:read:redemptions', 'channel:manage:redemptions'];
const moderateEverything = [
  readOrManage('blocked_terms'),
  readOrManage('chat_settings'),
  readOrManage('unban_requests'),
  readOrManage('banned_users'),
  readOrManage('chat_messages'),
  readOrManage('warnings'),
  ['moderator:read:moderators'],
  ['moderator:read:vips'],
];

/**
 * EventSub type (or type prefix ending in '.') to what subscribing to it needs: every inner list
 * must be satisfied, by any one of its scopes. Types that need nothing are simply absent. The
 * automod, charity, goal, hype train, poll, prediction and guest star families have not been
 * checked against Twitch's reference.
 */
const EVENTSUB: [string, string[][]][] = [
  ['automod.message.', [['moderator:manage:automod']]],
  ['automod.terms.', [['moderator:manage:automod']]],
  ['automod.settings.', [['moderator:read:automod_settings']]],
  ['channel.follow', [['moderator:read:followers']]],
  ['channel.subscribe', [['channel:read:subscriptions']]],
  ['channel.subscription.', [['channel:read:subscriptions']]],
  ['channel.cheer', [['bits:read']]],
  ['channel.ban', [['channel:moderate']]],
  ['channel.unban', [['channel:moderate']]],
  ['channel.unban_request.', [readOrManage('unban_requests')]],
  ['channel.moderate', moderateEverything],
  ['channel.moderator.', [['moderation:read']]],
  ['channel.vip.', [['channel:read:vips', 'channel:manage:vips']]],
  ['channel.channel_points_', [redemptions]],
  ['redeem', [redemptions]],
  ['channel.guest_star_', [['channel:read:guest_star', 'channel:manage:guest_star']]],
  ['channel.poll.', [['channel:read:polls', 'channel:manage:polls']]],
  ['channel.prediction.', [['channel:read:predictions', 'channel:manage:predictions']]],
  ['channel.charity_campaign.', [['channel:read:charity']]],
  ['channel.goal.', [['channel:read:goals']]],
  ['channel.hype_train.', [['channel:read:hype_train']]],
  ['channel.shield_mode.', [readOrManage('shield_mode')]],
  ['channel.shoutout.', [readOrManage('shoutouts')]],
];

function eventSubNeeds(type: string): string[][] {
  // An exact name first: 'channel.moderate' must not also catch 'channel.moderator.add'.
  const match =
    EVENTSUB.find(([key]) => key === type) ??
    EVENTSUB.find(([key]) => key.endsWith('.') && type.startsWith(key)) ??
    EVENTSUB.find(([key]) => key.endsWith('_') && type.startsWith(key));
  return match?.[1] ?? [];
}

/**
 * Everything currently needed: the base, the EventSub types events are listening for, and what
 * enabled plugins declare. A plugin asking for a scope the module does not know is ignored -
 * one invalid name in the authorize link makes Twitch refuse the whole authorization.
 */
export function requiredPermissions(eventSubTypes: string[]): RequiredPermission[] {
  const fromEvents = [...new Set(eventSubTypes)].flatMap((type) =>
    eventSubNeeds(type).map((anyOf) => ({
      account: 'broadcaster' as TwitchAccount,
      anyOf,
      neededBy: 'Events',
      reason: type === 'redeem' ? 'Channel point redeem trigger' : `${type} trigger`,
    })),
  );

  const fromPlugins = PluginService.getDeclaredPermissions('twitch')
    .filter((p) => knownScopes.includes(p.scope))
    .map((p) => ({
      account: (p.account === 'bot' ? 'bot' : 'broadcaster') as TwitchAccount,
      anyOf: [p.scope],
      neededBy: p.pluginName,
      reason: p.reason,
    }));

  return [...BASE, ...fromEvents, ...fromPlugins];
}

export function missingPermissions(required: RequiredPermission[], granted: string[]) {
  return required.filter((r) => !r.anyOf.some((scope) => granted.includes(scope)));
}

/**
 * What to ask Twitch for. Authorizing replaces the token's scopes, so this is the full set: a
 * scope already granted that satisfies a requirement is kept rather than swapped for another.
 */
export function scopesToRequest(required: RequiredPermission[], granted: string[]) {
  return [...new Set(required.map((r) => r.anyOf.find((s) => granted.includes(s)) ?? r.anyOf[0]))];
}
