import Axios, { AxiosError, AxiosResponse } from 'axios';
import fs from 'fs';
import ModuleService from '../../core/service/ModuleService';
import ShareService from '../../core/service/ShareService';
import { KeyedObject, userDir } from '../../Types';
import Twitch, { twitchLog } from './twitch';
import { scopes } from './TwitchConstants';

export default class TwitchApi {
  appToken = '';
  homeChannel = '';
  botUsername = '';
  botUserID = '';
  broadcasterUserID = '';
  private shoutoutQueue: {
    username: string;
    resolve: (value: KeyedObject) => void;
    reject: (reason?: any) => void;
  }[] = [];
  private shoutoutQueueRunning = false;
  private shoutoutAvailableAt = 0;

  getModule = () => {
    return ModuleService.getStreamModule('twitch') as Twitch;
  };

  // Ends a validation whose token refresh failed. The refresh token being rejected or missing
  // means only re-authorizing helps ('nologin', which callers stop on); anything else - the
  // token endpoint unreachable, Twitch having a bad moment - may pass, so it is an 'error'
  // the login retries. Either way the validation settles: left logging and nothing else, the
  // promise would never resolve and whatever awaits it would wait forever.
  private settleRefreshFailure(
    refreshError: any,
    who: string,
    res: (value: KeyedObject) => void,
    rej: (reason: KeyedObject) => void,
  ) {
    // Already a validation result: the re-validation after a successful refresh is what failed.
    if (refreshError?.status) {
      (refreshError.status == 'nologin' ? res : rej)(refreshError);
      return;
    }
    twitchLog(`Could not refresh the ${who} token:`, refreshError?.message ?? refreshError);
    const httpStatus = refreshError?.response?.status;
    if (typeof refreshError == 'string' || httpStatus == 400 || httpStatus == 401) {
      res({ status: 'nologin', error: `The ${who} token could not be refreshed. Please authorize again.` });
    } else {
      rej({ status: 'error', error: refreshError });
    }
  }

  validateBroadcaster = async (): Promise<KeyedObject> => {
    return new Promise((res, rej) => {
      const oauth = this.getModule().oauth;
      if (oauth.broadcaster_token == '' || oauth.broadcaster_token == null) {
        // A `return` here would only leave the executor: the promise never settles, and whatever
        // awaits a validation (a login, a widget request) waits on it forever.
        res({ status: 'nologin', error: 'No broadcaster token saved. Please authorize.' });
        return;
      }
      Axios({
        url: 'https://id.twitch.tv/oauth2/validate',
        method: 'get',
        headers: {
          Authorization: 'Bearer ' + oauth.broadcaster_token,
        },
      })
        .then((response: AxiosResponse) => {
          this.homeChannel = response.data.login;
          twitchLog('Validated broadcaster: ' + response.data.login + '!');
          res({ status: 'OK' });
        })
        .catch(async (error: AxiosError) => {
          twitchLog('Braodcaster validate error: ', error.message);
          if (error.response?.status == 401) {
            this.onBroadcasterAuthFailure()
              .then(async (newtoken) => {
                await this.validateBroadcaster();
                res({ status: 'newtoken', newtoken: newtoken });
              })
              .catch((refreshError) => this.settleRefreshFailure(refreshError, 'broadcaster', res, rej));
          } else {
            rej({ status: 'error', error: error });
          }
        });
    });
  };

  validateChatbot = async (): Promise<KeyedObject> => {
    const oauth = this.getModule().oauth;
    return new Promise((res, rej) => {
      if (oauth.refreshToken == '' || oauth.refreshToken == null) {
        twitchLog(
          "No chat oauth saved. Go into the Web UI, click the top for the navigation menu, then click 'authorize'. You must be on localhost to make auth tokens. If this is a fresh Spooder, you'll want to log in to twitch.tv as the account you use to broadcast first. Then go to the EventSub tab to copy your auth tokens to broadcaster.",
        );
        // Settled rather than abandoned: with no refresh token there is nothing to validate
        // against, and a promise that never resolves would stall every caller behind it - boot
        // included.
        res({ status: 'nologin', error: 'No chat refresh token saved. Please authorize.' });
        return;
      }
      Axios({
        url: 'https://id.twitch.tv/oauth2/validate',
        method: 'get',
        headers: {
          Authorization: 'Bearer ' + oauth.token,
        },
      })
        .then((response: AxiosResponse) => {
          this.botUsername = response.data.login;
          twitchLog('Validated Chatbot: ' + response.data.login + '!');
          res({ status: 'OK' });
        })
        .catch((error: AxiosError) => {
          twitchLog('Bot validate error: ', error.message);
          if (error.response?.status == 401) {
            this.onAuthenticationFailure()
              .then(async (newtoken: any) => {
                await this.validateChatbot();
                res({ status: 'newtoken', newtoken: newtoken });
              })
              .catch((refreshError) => this.settleRefreshFailure(refreshError, 'chatbot', res, rej));
          } else {
            rej({ status: 'error', error: error });
          }
        });
    });
  };

  /** The scopes an account's saved token carries, or null when there is no usable token. */
  getGrantedScopes = async (account: 'broadcaster' | 'bot'): Promise<string[] | null> => {
    const validate = async () => {
      const oauth = this.getModule().oauth;
      const token = account === 'broadcaster' ? oauth.broadcaster_token : oauth.token;
      if (!token) {
        return null;
      }
      const response = await Axios({
        url: 'https://id.twitch.tv/oauth2/validate',
        method: 'get',
        headers: { Authorization: 'Bearer ' + token },
      });
      return (response.data.scopes ?? []) as string[];
    };

    try {
      return await validate();
    } catch (e) {
      // Most likely just expired: let the usual validation refresh it, then ask once more.
      try {
        await (account === 'broadcaster' ? this.validateBroadcaster() : this.validateChatbot());
        return await validate();
      } catch (retryError) {
        return null;
      }
    }
  };

  validateViewer = async (token: string): Promise<KeyedObject> => {
    return new Promise((res, rej) => {
      Axios({
        url: 'https://id.twitch.tv/oauth2/validate',
        method: 'get',
        headers: {
          Authorization: 'Bearer ' + token,
        },
      })
        .then((response: AxiosResponse) => {
          twitchLog('Validated Viewer: ' + response.data.login + '!');
          res({ status: 'ok', data: response.data });
        })
        .catch((error: AxiosError) => {
          twitchLog('Viewer validate error: ', error);
        });
    });
  };

  async getUserId(channelName: string) {
    const oauth = this.getModule().oauth;

    return new Promise<string>((res, rej) => {
      if (!channelName) {
        rej('No channel name provided');
        return;
      }
      Axios({
        url: 'https://api.twitch.tv/helix/users?login=' + channelName,
        method: 'get',
        headers: {
          Authorization: 'Bearer ' + oauth.token,
          'Client-Id': oauth['client-id'],
        },
      })
        .then((response: AxiosResponse) => {
          res(response.data.data[0].id);
        })
        .catch(async (error: AxiosError) => {
          twitchLog('Broadcaster auth error: ', error);
          if (error.response?.status == 401) {
            this.onAuthenticationFailure()
              .then(() => {
                res(this.getUserId(channelName));
              })
              .catch((error: AxiosError) => {
                twitchLog('getUserId authentication failed: ', error.message);
                rej('getUserId authentication failed: ' + error.message);
              });
          } else {
            rej(error);
          }
          return;
        });
    });
  }

  getBroadcasterId() {
    return new Promise<string>((res, rej) => {
      console.log('getBroadcasterId');
      this.getUserId(this.homeChannel)
        .then((id) => {
          this.broadcasterUserID = id;
          res(id);
        })
        .catch((error) => {
          console.log('getBroadcasterId error', error);
          rej('No broadcaster id found');
        });
    });
  }

  queueShoutout = (username: string): Promise<KeyedObject> => {
    return new Promise((resolve, reject) => {
      this.shoutoutQueue.push({ username, resolve, reject });
      this.processShoutoutQueue();
    });
  };

  private processShoutoutQueue = async () => {
    if (this.shoutoutQueueRunning || this.shoutoutQueue.length === 0) {
      return;
    }
    this.shoutoutQueueRunning = true;
    const waitMs = Math.max(0, this.shoutoutAvailableAt - Date.now());
    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }

    const request = this.shoutoutQueue.shift()!;
    try {
      if (this.broadcasterUserID === '') {
        await this.getBroadcasterId();
      }
      const targetUserId = await this.getUserId(request.username);
      const response = await this.callBroadcasterApi(
        'https://api.twitch.tv/helix/chat/shoutouts?from_broadcaster_id=' +
          this.broadcasterUserID +
          '&to_broadcaster_id=' +
          targetUserId +
          '&moderator_id=' +
          this.broadcasterUserID,
        undefined,
        'POST',
      );
      this.shoutoutAvailableAt = Date.now() + 120000;
      request.resolve({ username: request.username, userId: targetUserId, response });
    } catch (error) {
      request.reject(error);
    } finally {
      this.shoutoutQueueRunning = false;
      this.processShoutoutQueue();
    }
  };

  getBotId() {
    return new Promise<string>((res, rej) => {
      this.getUserId(this.botUsername)
        .then((id) => {
          res(id);
        })
        .catch((error) => {
          console.log('getBotId error', error);
          rej(error);
        });
    });
  }

  getAppToken = async (): Promise<string> => {
    const oauth = this.getModule().oauth;
    if (this.appToken == '') {
      const twitchScopes = scopes;

      let scopeString = '';
      for (let t in twitchScopes) {
        if (twitchScopes[t] == '') {
          continue;
        }
        if (scopeString == '') {
          scopeString += twitchScopes[t];
        } else {
          scopeString += '+' + twitchScopes[t];
        }
      }

      const appParams =
        '?client_id=' +
        oauth['client-id'] +
        '&client_secret=' +
        oauth['client-secret'] +
        '&grant_type=client_credentials' +
        '&scope=' +
        scopeString;

      await Axios.post('https://id.twitch.tv/oauth2/token' + appParams)
        .then((response: AxiosResponse) => {
          if (typeof response.data.access_token != 'undefined') {
            this.appToken = response.data.access_token;
          }
        })
        .catch((error: Error) => {
          twitchLog('App token get error: ', error.message);
          throw error;
        });
    }
    return this.appToken;
  };

  onAuthenticationFailure = () => {
    twitchLog('Authentication failed, refreshing...');

    return new Promise((res, rej) => {
      const oauth = this.getModule().oauth;
      if (oauth.refreshToken == '' || oauth.refreshToken == null) {
        twitchLog('NO REFRESH TOKEN IN twitch.json');
        rej('NO REFRESH TOKEN IN twitch.json');
        return;
      }
      var refreshParams =
        '?client_id=' +
        oauth['client-id'] +
        '&client_secret=' +
        oauth['client-secret'] +
        '&grant_type=refresh_token' +
        '&refresh_token=' +
        oauth.refreshToken;

      Axios.post('https://id.twitch.tv/oauth2/token' + refreshParams)
        .then((response: AxiosResponse) => {
          if (typeof response.data.access_token != 'undefined') {
            oauth.token = response.data.access_token;
            twitchLog('TOKEN REFRESHED');
            fs.writeFile(userDir + '/settings/twitch.json', JSON.stringify(oauth), 'utf-8', () => {
              twitchLog('oauth saved!');
              res(oauth.token);
            });
          } else {
            rej('Token refresh response had no access_token');
          }
        })
        .catch((error: AxiosError) => {
          rej(error);
        });
    });
  };

  onBroadcasterAuthFailure = () => {
    twitchLog('Broadcaster auth failed, refreshing...');

    return new Promise((res, rej) => {
      const oauth = this.getModule().oauth;
      if (oauth.broadcaster_refreshToken == '' || oauth.broadcaster_refreshToken == null) {
        rej('Broadcaster refresh error: No broadcaster refresh token');
        return;
      }

      var refreshParams =
        '?client_id=' +
        oauth['client-id'] +
        '&client_secret=' +
        oauth['client-secret'] +
        '&grant_type=refresh_token' +
        '&refresh_token=' +
        oauth.broadcaster_refreshToken;

      Axios.post('https://id.twitch.tv/oauth2/token' + refreshParams)
        .then((response: AxiosResponse) => {
          if (typeof response.data.access_token != 'undefined') {
            oauth.broadcaster_token = response.data.access_token;

            twitchLog('BROADCASTER TOKEN REFRESHED');
            fs.writeFile(userDir + '/settings/twitch.json', JSON.stringify(oauth), 'utf-8', () => {
              twitchLog('broadcaster oauth saved!');
              res(oauth.broadcaster_token);
            });
          } else {
            rej('Token refresh response had no access_token');
          }
        })
        .catch((error: AxiosError) => {
          rej(error);
        });
    });
  };

  async getStreamInfo(username: string) {
    const oauth = this.getModule().oauth;
    const loggedIn = this.getModule().loggedIn;
    const broadcasterToken = oauth.broadcaster_token;
    if (loggedIn == false) {
      return;
    }
    return new Promise<KeyedObject>((res, rej) => {
      Axios({
        url: 'https://api.twitch.tv/helix/streams?user_login=' + username,
        method: 'GET',
        headers: {
          Authorization: 'Bearer ' + broadcasterToken,
          'Client-Id': oauth['client-id'],
          user_login: username,
        },
      })
        .then((response: AxiosResponse) => {
          if (response.data.data?.[0]) {
            res(response.data.data[0]);
          } else {
            res({ error: `No data for ${username}. They is not live.` });
          }
        })
        .catch(async (error: AxiosError) => {
          twitchLog('isStreamerLive fail', error.message);
          if (error.response?.status == 401) {
            this.onBroadcasterAuthFailure()
              .then(() => {
                res(this.getStreamInfo(username));
              })
              .catch((err: AxiosError) => {
                twitchLog('getStreamInfo Broadcaster authentication failed: ', err.message);
                rej('getStreamInfo Broadcaster authentication failed: ' + err.message);
              });
          } else {
            rej(error);
          }
        });
    });
  }

  isStreamerLive = async (username: string) => {
    const loggedIn = this.getModule().loggedIn;
    if (loggedIn == false) {
      return;
    }
    if (username == null) {
      username = this.homeChannel;
    }

    const streamInfo = await this.getStreamInfo(username);
    return streamInfo?.error ? false : true;
  };

  callBotApi = async (url: string, postBody?: KeyedObject, method?: string) => {
    const oauth = this.getModule().oauth;
    const loggedIn = this.getModule().loggedIn;
    method = method == null ? (postBody == null ? 'GET' : 'POST') : method;
    if (loggedIn == false) {
      return;
    }
    return new Promise((res, rej) => {
      Axios({
        url: url,
        method: method,
        headers: {
          'Client-Id': oauth['client-id'],
          Authorization: 'Bearer ' + oauth.token,
          'Content-Type': 'application/json',
        },
        data: postBody,
      })
        .then((data: AxiosResponse) => res(data.data))
        .catch((error: AxiosError) => {
          twitchLog('Bot API use error: ', error.message);
          if (error.response?.status == 401) {
            this.onAuthenticationFailure()
              .then(() => {
                res(this.callBotApi(url, postBody, method));
              })
              .catch((err: AxiosError) => {
                twitchLog('callBotApi authentication failed: ', err.message);
                rej('callBotApi authentication failed: ' + err.message);
              });
          } else {
            rej(error);
          }
        });
    });
  };

  callBroadcasterApi = async (
    url: string,
    postBody?: KeyedObject,
    method?: string,
    // Set on the one retry after a token refresh. Twitch also answers 401 for a scope the token
    // does not have, which no refresh can add - without this that request would loop forever.
    retried = false,
  ) => {
    const oauth = this.getModule().oauth;
    const loggedIn = this.getModule().loggedIn;
    method = method == null ? (postBody == null ? 'GET' : 'POST') : method;

    if (loggedIn == false) {
      return;
    }
    return new Promise((res, rej) => {
      Axios({
        url: url,
        method: method,
        headers: {
          'Client-Id': oauth['client-id'],
          Authorization: 'Bearer ' + oauth.broadcaster_token,
          'Content-Type': 'application/json',
        },
        data: postBody,
      })
        .then((data: AxiosResponse) => res(data.data))
        .catch((error: AxiosError) => {
          twitchLog('Broadcaster API use error: ', error.message);
          if (error.response?.status == 401 && !retried) {
            this.onBroadcasterAuthFailure()
              .then(() => {
                res(this.callBroadcasterApi(url, postBody, method, true));
              })
              .catch((err: AxiosError) => {
                twitchLog('callBroadcasterApi Broadcaster authentication failed: ', err.message);
                rej('callBroadcasterApi Broadcaster authentication failed: ' + err.message);
              });
          } else {
            rej(error);
          }
        });
    });
  };

  // Channel point custom rewards. All four go through callBroadcasterApi rather than Axios
  // directly, so a stale broadcaster token is refreshed and the call retried once instead of
  // surfacing as a 401 in the UI.
  //
  // Twitch splits these into two populations: rewards this client created (`only_manageable`),
  // which it may edit and delete, and every other reward on the channel, which it may only
  // read and match redemptions against. The redeem node's picker needs both - a graph can
  // trigger off any reward - so the caller says which set it wants.
  private rewardsUrl = async (query: KeyedObject = {}) => {
    if (this.broadcasterUserID == '') {
      await this.getBroadcasterId();
    }
    const params = new URLSearchParams({ broadcaster_id: this.broadcasterUserID });
    for (const key in query) {
      params.set(key, String(query[key]));
    }
    return `https://api.twitch.tv/helix/channel_points/custom_rewards?${params.toString()}`;
  };

  getCustomRewards = async (onlyManageable = false): Promise<KeyedObject[]> => {
    const url = await this.rewardsUrl(onlyManageable ? { only_manageable_rewards: 'true' } : {});
    const response = (await this.callBroadcasterApi(url)) as KeyedObject;
    return response?.data ?? [];
  };

  createCustomReward = async (reward: KeyedObject): Promise<KeyedObject | undefined> => {
    const url = await this.rewardsUrl();
    const response = (await this.callBroadcasterApi(url, reward, 'POST')) as KeyedObject;
    return response?.data?.[0];
  };

  updateCustomReward = async (
    id: string,
    reward: KeyedObject,
  ): Promise<KeyedObject | undefined> => {
    const url = await this.rewardsUrl({ id });
    const response = (await this.callBroadcasterApi(url, reward, 'PATCH')) as KeyedObject;
    return response?.data?.[0];
  };

  deleteCustomReward = async (id: string): Promise<void> => {
    // DELETE takes its id on the query string; a body here is ignored, and passing one would
    // only make callBroadcasterApi guess POST.
    const url = await this.rewardsUrl({ id });
    await this.callBroadcasterApi(url, undefined, 'DELETE');
  };

  private redemptionsUrl = async (query: KeyedObject = {}) => {
    if (this.broadcasterUserID == '') {
      await this.getBroadcasterId();
    }
    const params = new URLSearchParams({ broadcaster_id: this.broadcasterUserID });
    for (const key in query) {
      params.set(key, String(query[key]));
    }
    return `https://api.twitch.tv/helix/channel_points/custom_rewards/redemptions?${params.toString()}`;
  };

  // Twitch only lets a redemption read be scoped to one reward at a time, so a channel-wide
  // pending list means asking per reward and flattening - the widget wants a single list, not
  // one per reward. A reward that errors (e.g. one Spooder didn't create and can't be queried
  // for some reason) is dropped rather than failing the whole list.
  getPendingRedemptions = async (): Promise<KeyedObject[]> => {
    const rewards = await this.getCustomRewards(false);
    const redemptionsByReward = await Promise.all(
      rewards.map(async (reward) => {
        try {
          const url = await this.redemptionsUrl({
            reward_id: reward.id,
            status: 'UNFULFILLED',
            sort: 'OLDEST',
          });
          const response = (await this.callBroadcasterApi(url)) as KeyedObject;
          return (response?.data ?? []) as KeyedObject[];
        } catch (error: any) {
          twitchLog('Get redemptions error for reward', reward.id, error?.message ?? error);
          return [];
        }
      }),
    );
    return redemptionsByReward.flat();
  };

  // status is 'FULFILLED' to approve a redemption or 'CANCELED' to refund it - Twitch refunds
  // the channel points automatically on CANCELED, there is no separate refund call.
  updateRedemptionStatus = async (
    rewardId: string,
    redemptionId: string,
    status: 'FULFILLED' | 'CANCELED',
  ): Promise<KeyedObject | undefined> => {
    const url = await this.redemptionsUrl({ id: redemptionId, reward_id: rewardId });
    const response = (await this.callBroadcasterApi(url, { status }, 'PATCH')) as KeyedObject;
    return response?.data?.[0];
  };

  getChannelInfo = async (channel?: string | undefined): Promise<KeyedObject> => {
    const oauth = this.getModule().oauth;
    const loggedIn = this.getModule().loggedIn;
    const broadcasterToken = oauth.broadcaster_token;
    return new Promise((res, rej) => {
      if (loggedIn == false) {
        rej({ error: 'Not logged in' });
        return;
      }

      if (channel === undefined) {
        channel = this.broadcasterUserID;
      }

      Axios({
        url: 'https://api.twitch.tv/helix/channels?broadcaster_id=' + channel,
        method: 'GET',
        headers: {
          Authorization: 'Bearer ' + broadcasterToken,
          'Client-Id': oauth['client-id'],
        },
      })
        .then((response: AxiosResponse) => {
          if (response.data.data?.[0]) {
            res(response.data.data[0]);
          } else {
            res({ error: 'getChannelInfo error: No data' });
          }
        })
        .catch((error: AxiosError) => {
          if (error.response?.status == 401) {
            this.onBroadcasterAuthFailure()
              .then(() => {
                res(this.getChannelInfo(channel));
              })
              .catch((err: AxiosError) => {
                twitchLog('getChannelInfo Broadcaster authentication failed: ', err.message);
                rej('getChannelInfo Broadcaster authentication failed: ' + err.message);
              });
          } else {
            rej(error);
          }
        });
    });
  };

  // What a viewer thinks of as "the last stream" is split across two endpoints. /videos carries
  // the archive itself - title, duration, view count - but no game, tags or classification
  // labels; those live on /channels, and only as they stand right now rather than as they were
  // during that broadcast. Twitch exposes no per-VOD equivalent, so the channel's current values
  // are both the closest available and what a shoutout actually wants to read out.
  getLastStreamInfo = async (username: string): Promise<KeyedObject> => {
    const userInfo = await this.getUserInfo(username);
    // Optional chaining rather than a plain property read: an unknown login comes back from
    // getUserInfo as undefined (Twitch answers with an empty data array, which it indexes into).
    if (!userInfo?.id) {
      return { error: userInfo?.error || `No Twitch user found for ${username}` };
    }

    const [channelInfo, response] = await Promise.all([
      // Swallowed rather than awaited alongside: the archive is the point of this call, and
      // losing it because the channel lookup failed would be the worse trade.
      this.getChannelInfo(userInfo.id).catch((): KeyedObject => ({})),
      this.callBroadcasterApi(
        'https://api.twitch.tv/helix/videos?user_id=' + userInfo.id + '&type=archive&first=1',
      ),
    ]);
    const lastStream = (response as KeyedObject | undefined)?.data?.[0] ?? {
      error: `No archived streams found for ${username}`,
    };

    return { userInfo, channelInfo, lastStream };
  };

  // Cheermotes change on the order of months (Twitch adds a global set now and then; a channel
  // adds one when it unlocks a new tier), but a cheer needs them synchronously to render, so
  // they're fetched once and held. Keyed by broadcaster because the endpoint returns global
  // cheermotes *plus* that channel's own - a shared channel's cheer must not be drawn with the
  // home channel's custom set.
  cheermoteCache: { [broadcasterId: string]: { fetchedAt: number; data: KeyedObject[] } } = {};

  // Long enough that a normal stream fetches once, short enough that adding a cheermote
  // mid-stream shows up without a restart.
  static CHEERMOTE_CACHE_MS = 60 * 60 * 1000;

  // Global + channel cheermotes for a broadcaster, as helix's `data` array (see
  // parseCheermotes for the shape consumed out of it). Get Cheermotes needs no scope beyond a
  // valid token, so this asks for nothing existing users haven't already granted.
  //
  // Failure resolves to [] rather than rejecting: the caller is event dispatch, where the cost
  // of no cheermote list is a cheer rendered as plain text, and the cost of a rejection is a
  // dropped event.
  getCheermotes = async (broadcasterId?: string): Promise<KeyedObject[]> => {
    const id = broadcasterId || this.broadcasterUserID;
    if (!id || this.getModule().loggedIn == false) {
      return [];
    }

    const cached = this.cheermoteCache[id];
    if (cached && Date.now() - cached.fetchedAt < TwitchApi.CHEERMOTE_CACHE_MS) {
      return cached.data;
    }

    try {
      const response = (await this.callBroadcasterApi(
        'https://api.twitch.tv/helix/bits/cheermotes?broadcaster_id=' + id,
      )) as KeyedObject | undefined;
      const data = Array.isArray(response?.data) ? (response!.data as KeyedObject[]) : [];
      // A successful-but-empty response is still cached: it means this channel genuinely has
      // none, and re-asking on every cheer would be a request per cheer.
      this.cheermoteCache[id] = { fetchedAt: Date.now(), data };
      return data;
    } catch (e) {
      twitchLog('getCheermotes error: ', e);
      // Deliberately not cached - a network blip shouldn't cost the overlay its cheermotes for
      // the next hour. The stale set is better than nothing if there is one.
      return cached?.data ?? [];
    }
  };

  // The synchronous read, for callers that can't await one - tmi's chat events are dispatched
  // from a plain synchronous handler (see processTwitchEvent), and turning that async to fetch
  // a rarely-changing list would reorder plugin dispatch for every event on the chat path.
  // Returns whatever is cached (stale included, which is nearly always right for a list that
  // changes monthly) and kicks off a refresh in the background when it isn't fresh, so a cold
  // start self-heals by the next cheer instead of staying empty.
  getCachedCheermotes = (broadcasterId?: string): KeyedObject[] => {
    const id = broadcasterId || this.broadcasterUserID;
    if (!id) {
      return [];
    }
    const cached = this.cheermoteCache[id];
    if (!cached || Date.now() - cached.fetchedAt >= TwitchApi.CHEERMOTE_CACHE_MS) {
      this.getCheermotes(id).catch(() => {});
    }
    return cached?.data ?? [];
  };

  // Chat badges change about as rarely as cheermotes (a new sub-tier badge now and then), and
  // like cheermotes a chat message needs one synchronously to render - see getCachedBadges.
  // Keyed by broadcaster for the same reason as cheermoteCache: the global set is shared, but
  // the channel set (sub badges, bit badges) is not.
  badgeCache: {
    [broadcasterId: string]: { fetchedAt: number; data: Map<string, Map<string, KeyedObject>> };
  } = {};

  static BADGE_CACHE_MS = 60 * 60 * 1000;

  private indexBadges(sets: KeyedObject[]): Map<string, Map<string, KeyedObject>> {
    const index = new Map<string, Map<string, KeyedObject>>();
    for (const set of sets ?? []) {
      const versions = new Map<string, KeyedObject>();
      for (const version of set.versions ?? []) {
        versions.set(String(version.id), version);
      }
      index.set(String(set.set_id), versions);
    }
    return index;
  }

  // Global + channel chat badges for a broadcaster, merged into one set_id->version_id->version
  // map. Get Chat Badges needs no scope beyond a valid token. Failure resolves to an empty map
  // rather than rejecting, for the same reason as getCheermotes: the caller is event dispatch,
  // where the cost of no badge map is a message rendered without badges, not a dropped event.
  getChatBadges = async (broadcasterId?: string): Promise<Map<string, Map<string, KeyedObject>>> => {
    const id = broadcasterId || this.broadcasterUserID;
    if (!id || this.getModule().loggedIn == false) {
      return new Map();
    }

    const cached = this.badgeCache[id];
    if (cached && Date.now() - cached.fetchedAt < TwitchApi.BADGE_CACHE_MS) {
      return cached.data;
    }

    try {
      const [globalResponse, channelResponse] = await Promise.all([
        this.callBroadcasterApi('https://api.twitch.tv/helix/chat/badges/global') as Promise<
          KeyedObject | undefined
        >,
        this.callBroadcasterApi(
          'https://api.twitch.tv/helix/chat/badges?broadcaster_id=' + id,
        ) as Promise<KeyedObject | undefined>,
      ]);
      // Channel sets are indexed second so a channel's own version of a set (e.g. a
      // channel-specific subscriber badge) overrides the global entry for that set_id.
      const merged = this.indexBadges([
        ...(globalResponse?.data ?? []),
        ...(channelResponse?.data ?? []),
      ]);
      this.badgeCache[id] = { fetchedAt: Date.now(), data: merged };
      return merged;
    } catch (e) {
      twitchLog('getChatBadges error: ', e);
      return cached?.data ?? new Map();
    }
  };

  // The synchronous read for twitchjsify - chat messages are normalized from a plain
  // synchronous tmi.js handler, so this returns whatever is cached (stale included, which is
  // nearly always right for a set that changes monthly) and kicks a background refresh when
  // it isn't fresh. Mirrors getCachedCheermotes.
  getCachedBadges = (broadcasterId?: string): Map<string, Map<string, KeyedObject>> => {
    const id = broadcasterId || this.broadcasterUserID;
    if (!id) {
      return new Map();
    }
    const cached = this.badgeCache[id];
    if (!cached || Date.now() - cached.fetchedAt >= TwitchApi.BADGE_CACHE_MS) {
      this.getChatBadges(id).catch(() => {});
    }
    return cached?.data ?? new Map();
  };

  // Moderation endpoints all key off the broadcaster's own id twice - once as who's being
  // moderated in, once as who's doing the moderating. The broadcaster token is always a valid
  // moderator of its own channel (Twitch doesn't require a separate moderator grant for the
  // broadcaster), so there's no dependency on the bot account holding mod status.
  private moderationUrl = async (path: string, query: KeyedObject = {}) => {
    if (this.broadcasterUserID == '') {
      await this.getBroadcasterId();
    }
    const params = new URLSearchParams({
      broadcaster_id: this.broadcasterUserID,
      moderator_id: this.broadcasterUserID,
    });
    for (const key in query) {
      params.set(key, String(query[key]));
    }
    return `https://api.twitch.tv/helix/moderation/${path}?${params.toString()}`;
  };

  // durationSeconds omitted (or 0) means a permanent ban; Twitch's Ban User endpoint is shared
  // between ban and timeout and only differs by whether `duration` is present in the body.
  banOrTimeoutUser = async (
    userId: string,
    durationSeconds?: number,
    reason?: string,
  ): Promise<KeyedObject | undefined> => {
    const url = await this.moderationUrl('bans');
    const body: KeyedObject = { data: { user_id: userId, reason: reason ?? '' } };
    if (durationSeconds) {
      body.data.duration = durationSeconds;
    }
    const response = (await this.callBroadcasterApi(url, body, 'POST')) as KeyedObject;
    return response?.data?.[0];
  };

  banUser = (userId: string, reason?: string) => this.banOrTimeoutUser(userId, undefined, reason);

  timeoutUser = (userId: string, durationSeconds: number, reason?: string) =>
    this.banOrTimeoutUser(userId, durationSeconds, reason);

  unbanUser = async (userId: string): Promise<void> => {
    const url = await this.moderationUrl('bans', { user_id: userId });
    await this.callBroadcasterApi(url, undefined, 'DELETE');
  };

  deleteChatMessage = async (messageId: string): Promise<void> => {
    const url = await this.moderationUrl('chat', { message_id: messageId });
    await this.callBroadcasterApi(url, undefined, 'DELETE');
  };

  getUserInfoById = async (id: string): Promise<KeyedObject> => {
    const oauth = this.getModule().oauth;
    const loggedIn = this.getModule().loggedIn;
    const broadcasterToken = oauth.broadcaster_token;
    return new Promise(async (res, rej) => {
      if (loggedIn == false) {
        rej({ message: 'Not logged in' });
        return;
      }
      if (id === undefined) {
        rej({ message: 'getUserInfoById error: No id' });
      }
      Axios('https://api.twitch.tv/helix/users?id=' + id, {
        method: 'GET',
        headers: {
          'Client-Id': oauth['client-id'],
          Authorization: ' Bearer ' + broadcasterToken,
          'Content-Type': 'application/json',
        },
      })
        .then((response: AxiosResponse) => {
          if (response.data.data?.[0]) {
            //twitchLog('Got user info', response.data.data[0]);
            res(response.data.data[0]);
          } else {
            res({ error: 'getUserInfo error: No data' });
          }
        })
        .catch((error: AxiosError) => {
          if (error.response?.status == 401) {
            this.onBroadcasterAuthFailure()
              .then(() => {
                res(this.getUserInfoById(id));
              })
              .catch((err: AxiosError) => {
                twitchLog('getUserInfoById Broadcaster authentication failed: ', err.message);
                rej('getUserInfoById Broadcaster authentication failed: ' + err.message);
              });
          } else {
            rej(error);
          }
        });
    });
  };

  getUserInfo = async (user?: string | undefined): Promise<KeyedObject> => {
    const oauth = this.getModule().oauth;
    const loggedIn = this.getModule().loggedIn;
    const broadcasterToken = oauth.broadcaster_token;
    return new Promise(async (res, rej) => {
      if (loggedIn == false) {
        rej({ error: 'Not logged in' });
        return;
      }
      if (user === undefined) {
        user = this.homeChannel;
      }
      Axios('https://api.twitch.tv/helix/users?login=' + user, {
        method: 'GET',
        headers: {
          'Client-Id': oauth['client-id'],
          Authorization: ' Bearer ' + broadcasterToken,
          'Content-Type': 'application/json',
        },
      })
        .then((response: AxiosResponse) => {
          if (response.data.data) {
            //twitchLog('Got user info', response.data.data[0]);
            res(response.data.data[0]);
          } else {
            res({ error: 'getUserInfo error: No data' });
          }
        })
        .catch((error: AxiosError) => {
          if (error.response?.status == 401) {
            this.onBroadcasterAuthFailure()
              .then(() => {
                res(this.getUserInfo(user));
              })
              .catch((err: AxiosError) => {
                twitchLog('getUserInfo Broadcaster authentication failed: ', err.message);
                rej('getUserInfo Broadcaster authentication failed: ' + err.message);
              });
          } else {
            res({ error: 'getUserInfo error: ' + error.message });
          }
        });
    });
  };

  getSharedChannels = async () => {
    const loggedIn = this.getModule().loggedIn;
    const chat = this.getModule().chat;
    if (loggedIn == false || chat == null) {
      return [];
    }
    if (chat.chat?.readyState() == 'OPEN') {
      const channels = chat.activeChannels;
      if (channels.includes('#' + this.homeChannel)) {
        channels.splice(channels.indexOf('#' + this.homeChannel), 1);
      }
      channels.forEach((channel, index) => {
        if (channel.startsWith('#')) {
          channels[index] = channel.substring(1);
        }
      });
      return channels;
    } else {
      return [];
    }
  };

  getActiveShares = async () => {
    const shares = ShareService.getShares();
    const channels = await this.getSharedChannels();

    const activeShares = {} as KeyedObject;

    for (let c in channels) {
      const channel = channels[c];

      for (let s in shares) {
        if (shares[s].streamPlatforms.twitch.username == channel) {
          activeShares[s] = {
            platform: 'twitch',
            username: shares[s].streamPlatforms.twitch.username,
            displayName: shares[s].streamPlatforms.twitch.displayName,
            userId: shares[s].streamPlatforms.twitch.userId,
          };
        }
      }
    }

    return activeShares;
  };

  verifyShareTarget = (target: string) => {
    return new Promise<KeyedObject>((res, rej) => {
      this.getUserInfo(target)
        .then((userInfo) => {
          if (userInfo.error) {
            rej(userInfo.error);
            return;
          }
          res({
            username: userInfo.login,
            userId: userInfo.id,
            displayName: userInfo.display_name,
            profilePic: userInfo.profile_image_url,
          });
        })
        .catch((error) => {
          rej(error);
        });
    });
  };
}
