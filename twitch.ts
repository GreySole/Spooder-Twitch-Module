import { getPermissionStatus } from './TwitchPermissionStatus';
import fs from 'fs';
import { logEffects, spooderLog } from '../../core/Logging';
import { backoffDelay } from '../../core/util/BackoffUtil';
import { EventService } from '../../core/service/EventService';
import ShareService from '../../core/service/ShareService';
import { StreamModuleInterface } from '../../interface/StreamModuleInterface';
import {
  ActionExecutionContext,
  ActionNodeDef,
  EventGraph,
  KeyedObject,
  TriggerNodeDef,
  userDir,
} from '../../Types';
import TwitchApi from './TwitchApi';
import TwitchChat from './TwitchChat';
import TwitchCLI from './TwitchCLI';
import TwitchEventSub from './TwitchEventSub';
import {
  GENERIC_TEST_PARAMS,
  getTwitchEventSubTriggerNodes,
  REDEEM_TEST_PARAMS,
} from './TwitchEventSubTriggers';
import getResponseHandlers from './TwitchResponseHandlers';
import getRedemptionsWidgetRouter from './TwitchRedemptionsWidgetRouter';
import getChatWidgetRouter from './TwitchChatWidgetRouter';
import { modSafeRouter } from '../../core/util/ModRouterUtil';
import getTwitchRouters from './TwitchRouter';

export function twitchLog(...content: any[]) {
  console.log(logEffects('Bright'), logEffects('FgMagenta'), ...content, logEffects('Reset'));
}

// A video's thumbnail_url arrives as a template - Twitch leaves literal '%{width}x%{height}'
// in the path for the caller to fill in, and the URL 404s until it does. Substituted here so
// the port hands out something an overlay or a chat link can actually load.
const THUMBNAIL_SIZE = { width: 320, height: 180 };

function sizeThumbnail(url?: string): string {
  return (url ?? '')
    .replace('%{width}', String(THUMBNAIL_SIZE.width))
    .replace('%{height}', String(THUMBNAIL_SIZE.height));
}

export default class Twitch implements StreamModuleInterface {
  constructor() {
    if (fs.existsSync(userDir + '/settings/eventsub.json')) {
      twitchLog(
        "Obsolete Eventsub.json detected. Twitch eventsubs are now integrated with Spooder's event system. Go to the Twitch tab in the WebUI to convert your eventsubs!",
      );
    }
    if (fs.existsSync(userDir + '/settings/twitch.json')) {
      try {
        this.oauth = JSON.parse(
          fs.readFileSync(userDir + '/settings/twitch.json', { encoding: 'utf-8' }),
        );
        if (this.oauth.events != null) {
          twitchLog(
            "Obsolete events property in twitch.json detected. Twitch eventsubs are now integrated with Spooder's event system. Go to the Twitch tab in the WebUI to convert your eventsubs!",
          );
        }
      } catch (e) {
        if (fs.existsSync(userDir + '/settings/oauth.json')) {
          try {
            this.oauth = JSON.parse(
              fs.readFileSync(userDir + '/settings/oauth.json', { encoding: 'utf-8' }),
            );
            fs.writeFileSync(
              userDir + '/settings/twitch.json',
              JSON.stringify(this.oauth),
              'utf-8',
            );
            fs.rmSync(userDir + '/settings/oauth.json');
            twitchLog('Obsolete oauth.json is now twitch.json!');
          } catch (e) {
            twitchLog('FAILED TO READ OAUTH FILE');
            this.oauth = {};
          }
        } else {
          twitchLog('FAILED TO READ TWITCH FILE');
          this.oauth = {};
        }
      }
    }
  }

  shareUsers = {} as KeyedObject;

  onPluginsLoaded() {}

  onSharesChanged() {
    if (!this.loggedIn) {
      return;
    }
    const shares = ShareService.getShares();
    this.shareUsers = {};
    for (const s in shares) {
      if (!shares[s].streamPlatforms.twitch) {
        continue;
      }
      this.shareUsers[shares[s].streamPlatforms.twitch.username] = s;
    }

    this.eventsub.getEventSubs().then(async (eventSubs) => {
      if (!eventSubs) {
        return;
      }
      for (let u in this.shareUsers) {
        const shareId = this.shareUsers[u];
        if (shares[shareId].autoShare) {
          const twitchId = shares[shareId].streamPlatforms.twitch.userId;
          let userAutoShareSet = [] as string[];
          for (let e in eventSubs) {
            if (eventSubs[e].type != 'stream.online' && eventSubs[e].type != 'stream.offline') {
              continue;
            }
            const eventSub = eventSubs[e];
            if (
              eventSub.condition.broadcaster_user_id == twitchId &&
              eventSub.status === 'enabled'
            ) {
              userAutoShareSet.push(eventSub.type);
              continue;
            } else if (
              eventSub.condition.broadcaster_user_id == twitchId &&
              eventSub.status !== 'enabled'
            ) {
              await this.eventsub.deleteEventSub(eventSub.id);
              continue;
            }
          }

          if (!userAutoShareSet.includes('stream.online')) {
            await this.eventsub.initEventSub('stream.online', twitchId);
          }

          if (!userAutoShareSet.includes('stream.offline')) {
            await this.eventsub.initEventSub('stream.offline', twitchId);
          }
        }
      }
    });
  }

  getRouters() {
    const { router, publicRouter } = getTwitchRouters();
    // Each widget gets its own path/router under /twitch/widgets rather than adding routes
    // to TwitchRouter.ts directly, so a widget's API stays a self-contained file as more
    // widgets are added. Path matches the static widget's own folder name under widgets/.
    router.use('/widgets/twitch_redemption_queue', getRedemptionsWidgetRouter());
    router.use('/widgets/twitch_chat', getChatWidgetRouter());
    return {
      baseUrl: '/twitch',
      router,
      publicRouter,
      // What the Twitch node inspectors and test panel call: reading the channel's rewards, and
      // firing a mock event. Creating, editing and deleting rewards stays the owner's.
      modRouter: modSafeRouter(router, [
        'GET /get_channelpoint_rewards',
        'GET /is_cli_installed',
        'GET /get_test_eventsub_status',
        'POST /test_trigger_node',
      ]),
    };
  }

  onExternalNetworkChanged() {
    if (!this.loggedIn) {
      return;
    }
    if (this.oauth.useWebhookTransport) {
      this.eventsub.refreshEventSubs();
    }
  }

  oauth = {} as KeyedObject;
  api = new TwitchApi();
  eventsub = new TwitchEventSub();
  chat = new TwitchChat();
  cli = new TwitchCLI();
  activeViewers = {} as KeyedObject;

  getMissingPermissions = async () => {
    const status = await getPermissionStatus(this);
    return [...status.broadcaster.missing, ...status.bot.missing].map((m) => ({
      account: m.account,
      scope: m.anyOf[0],
      neededBy: m.neededBy,
      reason: m.reason,
    }));
  };

  getPluginFunctions = () => {
    if (this.loggedIn === false) {
      return {};
    }
    return {
      getUserInfo: this.api.getUserInfo.bind(this.api),
      getUserInfoById: this.api.getUserInfoById.bind(this.api),
      callBroadcasterApi: this.api.callBroadcasterApi.bind(this.api),
      callBotApi: this.api.callBotApi.bind(this.api),
      getBroadcasterId: this.api.getBroadcasterId.bind(this.api),
      getBotId: this.api.getBotId.bind(this.api),
      isStreamerLive: this.api.isStreamerLive.bind(this.api),
      getStreamInfo: this.api.getStreamInfo.bind(this.api),
      getChannelInfo: this.api.getChannelInfo.bind(this.api),
      broadcasterUsername: this.api.homeChannel,
      botUsername: this.api.botUsername,
    };
  };

  getTriggerNodes = (): TriggerNodeDef[] => {
    return [
      {
        id: 'channel_point_redeem',
        label: 'Channel Point Redeem',
        description:
          'Fires when a channel point reward is redeemed. Pick the reward on the card; select the node to edit that reward on Twitch, or to create, disable, or delete rewards.',
        form: {
          // Custom rather than 'select': the options are the channel's live reward list, which
          // only the frontend can fetch, and the picker doubles as the anchor for the reward
          // editor in the inspector. Renderer registered as 'rewardSelect' by the WebUI's
          // twitch module.
          rewardId: { label: 'Reward', type: 'custom', options: { component: 'rewardSelect' } },
          overrideAutoFulfill: { label: 'Override Auto-Fulfill', type: 'boolean' },
        },
        defaults: { rewardId: '', overrideAutoFulfill: false },
        outputs: [
          { id: 'rewardTitle', label: 'Reward Title', dataType: 'string' },
          { id: 'status', label: 'Status', dataType: 'string' },
          { id: 'username', label: 'Username', dataType: 'string' },
          { id: 'displayName', label: 'Display Name', dataType: 'string' },
          { id: 'userId', label: 'User ID', dataType: 'string' },
          // OnEventSubReceived always sets streamMessage.message from event.user_input, the
          // same port id 'message' every other text-bearing trigger (cheer, resub) exposes it
          // under - this node was just never wired to it.
          { id: 'message', label: 'User Input', dataType: 'string' },
        ],
        test: {
          params: REDEEM_TEST_PARAMS,
          note: "The test redeems whichever reward this node is set to, so it matches the node's own filter.",
        },
      },
      {
        id: 'eventsub_event',
        label: 'EventSub Event (Other)',
        description:
          "Fires on any Twitch EventSub notification by its raw subscription type string - an escape hatch for event types that don't have a dedicated node above yet. See Twitch's EventSub docs for valid type strings (e.g. 'channel.chat.notification').",
        form: {
          type: { label: 'Subscription Type', type: 'text' },
        },
        defaults: { type: '' },
        outputs: [
          { id: 'type', label: 'Event Type', dataType: 'string' },
          { id: 'username', label: 'Username', dataType: 'string' },
          { id: 'displayName', label: 'Display Name', dataType: 'string' },
          { id: 'userId', label: 'User ID', dataType: 'string' },
        ],
        test: {
          params: GENERIC_TEST_PARAMS,
          note: 'Fires whatever Subscription Type is typed above. The Twitch CLI has to support that type - it covers most, but not all, of them.',
        },
      },
      ...getTwitchEventSubTriggerNodes(),
    ];
  };

  getActionNodes = (): ActionNodeDef[] => {
    return [
      {
        id: 'get_stream_info',
        label: 'Get Stream Info',
        description:
          'Looks up the most recent archived broadcast for a Twitch username. Game, Tags and Content Classification Labels describe the channel as it stands now - Twitch records none of them against the archive itself. The exec output waits until Twitch responds.',
        form: {
          username: { label: 'Username', type: 'text', portType: 'string' },
        },
        defaults: { username: '' },
        outputs: [
          { id: 'id', label: 'Video ID', dataType: 'string' },
          { id: 'streamId', label: 'Stream ID', dataType: 'string' },
          { id: 'title', label: 'Title', dataType: 'string' },
          { id: 'displayName', label: 'Display Name', dataType: 'string' },
          { id: 'gameName', label: 'Game', dataType: 'string' },
          { id: 'duration', label: 'Duration', dataType: 'string' },
          { id: 'createdAt', label: 'Created At', dataType: 'string' },
          { id: 'url', label: 'URL', dataType: 'string' },
          { id: 'thumbnailUrl', label: 'Thumbnail URL', dataType: 'string' },
          { id: 'viewCount', label: 'View Count', dataType: 'number' },
          { id: 'language', label: 'Language', dataType: 'string' },
          // Arrays of strings. 'any' is as close as a port type gets - see the array nodes,
          // which take these as their subject (Array Join turns tags into a chat line).
          { id: 'tags', label: 'Tags', dataType: 'any' },
          {
            id: 'contentClassificationLabels',
            label: 'Content Classification Labels',
            dataType: 'any',
          },
        ],
      },
      {
        id: 'get_channel_info',
        label: 'Get Channel Info',
        description:
          'Looks up a Twitch username and exposes profile and channel metadata. The exec output waits until Twitch responds.',
        form: {
          username: { label: 'Username', type: 'text', portType: 'string' },
        },
        defaults: { username: '' },
        outputs: [
          { id: 'id', label: 'User ID', dataType: 'string' },
          { id: 'login', label: 'Login', dataType: 'string' },
          { id: 'displayName', label: 'Display Name', dataType: 'string' },
          { id: 'bio', label: 'Bio', dataType: 'string' },
          { id: 'profileImageUrl', label: 'Profile Image URL', dataType: 'string' },
          { id: 'offlineImageUrl', label: 'Offline Image URL', dataType: 'string' },
          { id: 'broadcasterType', label: 'Broadcaster Type', dataType: 'string' },
          { id: 'gameId', label: 'Game ID', dataType: 'string' },
          { id: 'gameName', label: 'Game', dataType: 'string' },
          { id: 'title', label: 'Title', dataType: 'string' },
          { id: 'language', label: 'Language', dataType: 'string' },
          { id: 'isBrandedContent', label: 'Branded Content', dataType: 'boolean' },
          // See get_stream_info: string arrays, and 'any' is the port type for them.
          { id: 'tags', label: 'Tags', dataType: 'any' },
          {
            id: 'contentClassificationLabels',
            label: 'Content Classification Labels',
            dataType: 'any',
          },
        ],
      },
      {
        id: 'shoutout',
        label: 'Shoutout',
        description:
          "Queues a Twitch shoutout. Shoutouts are sent one at a time with Twitch's two-minute rate limit between requests.",
        form: {
          username: { label: 'Username', type: 'text', portType: 'string' },
        },
        defaults: { username: '' },
        outputs: [
          { id: 'username', label: 'Username', dataType: 'string' },
          { id: 'userId', label: 'User ID', dataType: 'string' },
        ],
      },
    ];
  };

  executeActionNode = (nodeId: string, values: KeyedObject, ctx: ActionExecutionContext) => {
    return async () => {
      if (nodeId === 'get_stream_info') {
        const streamInfo = await this.api.getLastStreamInfo(values.username);
        const lastStream = streamInfo.lastStream ?? {};
        const channelInfo = streamInfo.channelInfo ?? {};
        return {
          id: lastStream.id ?? '',
          streamId: lastStream.stream_id ?? '',
          title: lastStream.title ?? '',
          displayName: streamInfo.userInfo?.display_name ?? '',
          // From /channels: a video object carries no game at all, so reading game_name off
          // the archive - as this did - was always an empty string.
          gameName: channelInfo.game_name ?? '',
          duration: lastStream.duration ?? '',
          createdAt: lastStream.created_at ?? '',
          url: lastStream.url ?? '',
          thumbnailUrl: sizeThumbnail(lastStream.thumbnail_url),
          viewCount: Number(lastStream.view_count ?? 0),
          language: lastStream.language ?? '',
          tags: channelInfo.tags ?? [],
          contentClassificationLabels: channelInfo.content_classification_labels ?? [],
        };
      }
      if (nodeId === 'get_channel_info') {
        const userInfo = await this.api.getUserInfo(values.username);
        if (!userInfo?.id) {
          return {
            id: '',
            login: '',
            displayName: '',
            bio: userInfo?.error ?? '',
            profileImageUrl: '',
            offlineImageUrl: '',
            broadcasterType: '',
            gameId: '',
            gameName: '',
            title: '',
            language: '',
            isBrandedContent: false,
            tags: [],
            contentClassificationLabels: [],
          };
        }
        const channelInfo = await this.api.getChannelInfo(userInfo.id);
        return {
          id: userInfo.id,
          login: userInfo.login ?? '',
          displayName: userInfo.display_name ?? '',
          bio: userInfo.description ?? '',
          profileImageUrl: userInfo.profile_image_url ?? '',
          offlineImageUrl: userInfo.offline_image_url ?? '',
          broadcasterType: userInfo.broadcaster_type ?? '',
          gameId: channelInfo.game_id ?? '',
          gameName: channelInfo.game_name ?? '',
          title: channelInfo.title ?? '',
          language: channelInfo.broadcaster_language ?? '',
          isBrandedContent: channelInfo.is_branded_content === true,
          tags: channelInfo.tags ?? [],
          contentClassificationLabels: channelInfo.content_classification_labels ?? [],
        };
      }
      if (nodeId === 'shoutout') {
        const result = await this.api.queueShoutout(values.username);
        return { username: result.username, userId: result.userId };
      }
      spooderLog(`Unknown twitch action node '${nodeId}' for event ${ctx.eventName}`);
    };
  };

  getChannelInfo = this.api.getChannelInfo;
  getUserInfo = this.api.getUserInfo;
  verifyShareTarget = this.api.verifyShareTarget.bind(this.api);
  getActiveShares = async () => {
    const shares = ShareService.getShares();
    const channels = await this.api.getSharedChannels();
    const activeShares = {} as KeyedObject;
    for (let c in channels) {
      const channel = channels[c];
      const shareId = this.shareUsers[channel];
      if (shareId == null) {
        continue;
      }
      activeShares[shareId] = {
        platform: 'twitch',
        username: shares[shareId].streamPlatforms.twitch.username,
        displayName: shares[shareId].streamPlatforms.twitch.displayName,
        userId: shares[shareId].streamPlatforms.twitch.userId,
      };
    }
    return activeShares;
  };
  joinChannel = this.chat.joinChannel;
  leaveChannel = this.chat.leaveChannel;
  refreshEventSubs = this.eventsub.refreshEventSubs;
  getResponseHandlers = getResponseHandlers;
  refreshShareUserInfo(id: string): Promise<KeyedObject> {
    return new Promise((res, rej) => {
      this.api
        .getUserInfoById(id)
        .then((data) => {
          //twitchLog('Got user info', data);
          res({
            username: data.login,
            displayName: data.display_name,
            profilePic: data.profile_image_url,
          });
        })
        .catch((e) => {
          twitchLog('Failed to get user info', e.message);
          rej(e);
        });
    });
  }

  get lastMessage() {
    return this.chat.lastMessage;
  }
  get homeChannel() {
    return this.api.homeChannel;
  }
  loggedIn = false;

  private loginAttempts = 0;
  private loginRetryTimer: NodeJS.Timeout | undefined;

  private scheduleLoginRetry(startChat: boolean) {
    const delay = backoffDelay(this.loginAttempts++);
    twitchLog(`Twitch login failed - trying again in ${delay / 1000}s...`);
    this.loginRetryTimer = setTimeout(() => {
      this.loginRetryTimer = undefined;
      this.autoLogin(startChat);
    }, delay);
  }

  // Never rejects: an unexpected failure is retried like an outage, so a bad token or a
  // throwing startup step cannot surface as an unhandled rejection and take the app down.
  async autoLogin(startChat = true): Promise<boolean> {
    try {
      return await this.runAutoLogin(startChat);
    } catch (error: any) {
      twitchLog('Twitch login error', error?.message ?? error);
      this.scheduleLoginRetry(startChat);
      return false;
    }
  }

  private async runAutoLogin(startChat: boolean): Promise<boolean> {
    {
      if (
        this.oauth.token == '' ||
        this.oauth.token == null ||
        this.oauth['client-id'] == '' ||
        this.oauth['client-id'] == null ||
        this.oauth['client-secret'] == '' ||
        this.oauth['client-secret'] == null
      ) {
        twitchLog('No Twitch tokens.');
        return false;
      }

      // A login that has to wait out an outage is retried, not abandoned: validating the
      // tokens is the first thing that needs the network, so that is where a Twitch or
      // connectivity problem at boot shows up. Left uncaught, the rejection would reach the
      // process-level crash handler instead.
      clearTimeout(this.loginRetryTimer);
      this.loginRetryTimer = undefined;

      let botStatus = await this.api.validateChatbot().catch(
        (error) => (error?.status ? error : { status: 'error', error }),
      );

      if (botStatus.status == 'newtoken') {
        this.oauth['token'] = botStatus.newtoken;
      } else if (botStatus.status == 'nologin') {
        // Missing credentials, not an outage: retrying can't help until someone authorizes.
        twitchLog('CHATBOT NOT LOGGED IN', botStatus.error);
        return false;
      } else if (botStatus.status == 'error') {
        twitchLog('CHATBOT ERROR', botStatus.error?.message ?? botStatus.error);
        this.scheduleLoginRetry(startChat);
        return false;
      }

      if (
        this.oauth.broadcaster_refreshToken != '' &&
        this.oauth.broadcaster_refreshToken != null
      ) {
        let broadcasterStatus = await this.api.validateBroadcaster().catch(
          (error) => (error?.status ? error : { status: 'error', error }),
        );
        if (broadcasterStatus.status == 'newtoken') {
          this.oauth['broadcaster_token'] = broadcasterStatus.newtoken;
        } else if (broadcasterStatus.status == 'nologin') {
          twitchLog('BROADCASTER NOT LOGGED IN', broadcasterStatus.error);
          return false;
        } else if (broadcasterStatus.status == 'error') {
          twitchLog('BROADCASTER ERROR', broadcasterStatus.error?.message ?? broadcasterStatus.error);
          this.scheduleLoginRetry(startChat);
          return false;
        }
      }

      this.loginAttempts = 0;
      this.chat.runChat();
      this.eventsub.initialize();
      this.loggedIn = true;
      // Warm the cheermote cache so the first cheer of a stream renders its art rather than
      // plain text - the chat path reads the cache synchronously and can't fetch on demand.
      // Deliberately not awaited: login must not wait on, or fail over, a decoration.
      this.api
        .getBroadcasterId()
        .then((broadcasterId) => this.api.getCheermotes(broadcasterId))
        .catch(() => {});
      return true;
    }
  }

  get sayInChat() {
    return this.chat.sayInChat.bind(this.chat);
  }

  getStreamOnlineEvent() {
    const events = EventService.getEvents();
    for (let e in events) {
      if (events[e].triggers.twitch.type == 'stream.online') {
        return events[e];
      }
    }
  }

  async onEventFileSaved() {
    this.eventsub.refreshEventSubs();
    this.syncChannelPointRewardEnabledState();
  }

  // A reward can be wired up as a channel_point_redeem callback in more than one event, and
  // those events can sit in different groups - so a reward is only disabled on Twitch once
  // every group referencing it is disabled, and re-enabled as soon as any of them isn't.
  async syncChannelPointRewardEnabledState() {
    if (!this.loggedIn) {
      return;
    }

    const disabledGroups = new Set(EventService.getDisabledGroups());
    const graphs = EventService.getGraphs() as { [eventId: string]: EventGraph };

    const enabledRewardIds = new Set<string>();
    const disabledRewardIds = new Set<string>();

    for (const eventId in graphs) {
      const graph = graphs[eventId];
      const groupEnabled = !disabledGroups.has(graph.group);
      for (const node of graph.nodes) {
        if (
          node.kind !== 'callback' ||
          node.moduleName !== 'twitch' ||
          node.nodeTypeId !== 'channel_point_redeem'
        ) {
          continue;
        }
        const rewardId = node.values?.rewardId;
        if (!rewardId) {
          continue;
        }
        (groupEnabled ? enabledRewardIds : disabledRewardIds).add(rewardId);
      }
    }
    // A reward referenced by at least one enabled group stays enabled even if some other
    // disabled group also points at it.
    for (const rewardId of enabledRewardIds) {
      disabledRewardIds.delete(rewardId);
    }

    if (enabledRewardIds.size === 0 && disabledRewardIds.size === 0) {
      return;
    }

    // Only rewards this app created can be updated through the API - a reward set up directly
    // on Twitch's dashboard is readable (for redemption matching) but not ours to toggle.
    let manageableRewards: KeyedObject[];
    try {
      manageableRewards = await this.api.getCustomRewards(true);
    } catch (error: any) {
      twitchLog('Failed to fetch custom rewards for enable/disable sync: ', error.message ?? error);
      return;
    }

    for (const reward of manageableRewards) {
      const shouldBeEnabled = enabledRewardIds.has(reward.id)
        ? true
        : disabledRewardIds.has(reward.id)
          ? false
          : null;
      if (shouldBeEnabled === null || reward.is_enabled === shouldBeEnabled) {
        continue;
      }
      try {
        await this.api.updateCustomReward(reward.id, { is_enabled: shouldBeEnabled });
      } catch (error: any) {
        twitchLog(
          `Failed to ${shouldBeEnabled ? 'enable' : 'disable'} reward ${reward.id}: `,
          error.message ?? error,
        );
      }
    }
  }
}
