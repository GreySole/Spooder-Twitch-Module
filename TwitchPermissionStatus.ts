import type Twitch from './twitch';
import {
  missingPermissions,
  requiredPermissions,
  scopesToRequest,
  TwitchAccount,
} from './TwitchPermissions';

/** Required against granted, per account - what the Twitch tab shows and authorizes with. */
export async function getPermissionStatus(twitch: Twitch) {
  const events = twitch.eventsub.getTwitchTriggeredEvents();
  const required = requiredPermissions(
    Object.values(events).map((event: any) => String(event.triggers.twitch.type ?? '')),
  );

  const status = async (account: TwitchAccount) => {
    const granted = await twitch.api.getGrantedScopes(account);
    const mine = required.filter((r) => r.account === account);
    return {
      authorized: granted !== null,
      // Nothing to report as missing before the account is authorized at all.
      missing: granted === null ? [] : missingPermissions(mine, granted),
      required: mine,
      scopes: scopesToRequest(mine, granted ?? []),
    };
  };

  const [broadcaster, bot] = await Promise.all([status('broadcaster'), status('bot')]);
  return { broadcaster, bot };
}
