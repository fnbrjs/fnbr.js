import { EventEmitter } from 'events';
import Enums from '../enums/Enums';
import {
  chunk, consoleQuestion, toFortniteLobbyId, toEOSPartyId, parseBlurlStream, parseM3U8File,
} from './util/Util';
import Auth from './auth/Auth';
import Http from './http/HTTP';
import AsyncLock from './util/AsyncLock';
import Endpoints from '../resources/Endpoints';
import XMPP from './xmpp/XMPP';
import Friend from './structures/friend/Friend';
import UserNotFoundError from './exceptions/UserNotFoundError';
import StatsPrivacyError from './exceptions/StatsPrivacyError';
import CreatorCode from './structures/CreatorCode';
import CreatorCodeNotFoundError from './exceptions/CreatorCodeNotFoundError';
import FriendNotFoundError from './exceptions/FriendNotFoundError';
import IncomingPendingFriend from './structures/friend/IncomingPendingFriend';
import OutgoingPendingFriend from './structures/friend/OutgoingPendingFriend';
import BlockedUser from './structures/user/BlockedUser';
import ClientParty from './structures/party/ClientParty';
import Party from './structures/party/Party';
import PartyNotFoundError from './exceptions/PartyNotFoundError';
import PartyPermissionError from './exceptions/PartyPermissionError';
import RadioStation from './structures/RadioStation';
import SentPartyJoinRequest from './structures/party/SentPartyJoinRequest';
import CreativeIslandNotFoundError from './exceptions/CreativeIslandNotFoundError';
import Stats from './structures/Stats';
import EventTimeoutError from './exceptions/EventTimeoutError';
import FortniteServerStatus from './structures/FortniteServerStatus';
import EpicgamesServerStatus from './structures/EpicgamesServerStatus';
import TournamentManager from './managers/TournamentManager';
import { AuthSessionStoreKey } from '../resources/enums';
import { connectionRetryDelays } from '../resources/constants';
import AuthenticationMissingError from './exceptions/AuthenticationMissingError';
import EpicgamesAPIError from './exceptions/EpicgamesAPIError';
import RetryAbandonedError from './exceptions/RetryAbandonedError';
import UserManager from './managers/UserManager';
import FriendManager from './managers/FriendManager';
import STWManager from './managers/STWManager';
import EOSPartyManager from './managers/EOSPartyManager';
import STOMP from './stomp/STOMP';
import ChatManager from './managers/ChatManager';
import FriendPresence from './structures/friend/FriendPresence';
import type {
  BlurlStreamData, CreativeIslandData,
  BlurlStreamMasterPlaylistData, FortniteVersionResponse, CreativeDiscoverySurface,
  FortniteMatchmakingResponse,
} from '../resources/httpResponses';
import type {
  ClientOptions, ClientConfig, ClientEvents, FortnitePartyConfig, FortnitePartyOptions, Schema,
  CreativeDiscoveryOptions, BlurlStream, Language, FortnitePartyData, EOSPartyData,
  PresenceOnlineType, BRAccountLevelData, RankedTrack, RankedProgress,
  EOSPresencePropsInGame,
} from '../resources/structs';

/**
 * Represents the main client
 */
class Client extends EventEmitter {
  /**
   * Timeouts set by {@link Client#setTimeout} that are still active
   */

  private timeouts: Set<NodeJS.Timeout>;

  /**
   * Intervals set by {@link Client#setInterval} that are still active
   */

  private intervals: Set<NodeJS.Timeout>;

  /**
   * All client configuration options
   */
  public config: ClientConfig;

  /**
   * Authentication manager
   */
  public auth: Auth;

  /**
   * Lock used to pause certain incoming xmpp messages while the bots party is being modified
   */
  public partyLock: AsyncLock;

  /**
   * Lock used to pause xmpp presences while the friend caches are being populated
   */
  public cacheLock: AsyncLock;

  /**
   * HTTP manager
   */
  public http: Http;

  /**
   * User manager
   */
  public user: UserManager;

  /**
   * Whether the client is fully started
   */
  public isReady: boolean;

  /**
   * XMPP manager
   */
  public xmpp: XMPP;

  /**
   * EOS Connect STOMP manager
   */
  public stomp: STOMP;

  /**
   * EOS Party v2 REST manager
   */
  public eosParty: EOSPartyManager;

  /**
   * Friend manager
   */
  public friend: FriendManager;

  /**
   * The client's current party
   */
  public party?: ClientParty;

  /**
   * The client's tournament manager.
   */
  public tournaments: TournamentManager;

  /**
   * The last saved client party member meta
   */
  public lastPartyMemberMeta?: Schema;

  /**
   * Fortnite: Save The World manager
   */
  public stw: STWManager;

  /**
   * EOS: Chat Manager
   */
  public chat: ChatManager;

  /**
   * Timer for keeping the EOS Party connection alive
   */
  private eosPartyKeepAliveTimer?: NodeJS.Timeout;
  private statusUpdateTimer?: NodeJS.Timeout;
  private partyRecovery?: Promise<void>;
  private fortniteVersionExpiresAt?: number;
  private discoveryAccess?: { stream: string; token: string };

  /**
   * @param config The client's configuration options
   */
  constructor(config: ClientOptions = {}) {
    super();

    this.config = {
      savePartyMemberMeta: true,
      http: {},
      debug: undefined,
      httpDebug: undefined,
      xmppDebug: undefined,
      defaultStatus: undefined,
      // Preserve access through the public, mutable Enums object.
      // eslint-disable-next-line import-x/no-named-as-default-member
      defaultOnlineType: Enums.PresenceOnlineType.ONLINE,
      statusUpdateInterval: 10 * 60 * 1000,
      platform: 'WIN',
      defaultPartyMemberMeta: {},
      xmppKeepAliveInterval: 30,
      xmppMaxConnectionRetries: 4,
      xmppConnectionRetryBackoff: [...connectionRetryDelays],
      stompMaxConnectionRetries: 4,
      stompConnectionRetryBackoff: [...connectionRetryDelays],
      createParty: true,
      forceNewParty: true,
      disablePartyService: false,
      connectToXMPP: true,
      connectToSTOMP: true,
      fetchFriends: true,
      restRetryLimit: 1,
      handleRatelimits: true,
      partyBuildId: undefined,
      fortniteVersion: undefined,
      restartOnInvalidRefresh: false,
      language: 'en',
      friendOnlineConnectionTimeout: 30000,
      friendOfflineTimeout: 300000,
      eosDeploymentId: '62a9473a2dca46b29ccf17577fcf42d7',
      xmppConnectionTimeout: 15000,
      stompConnectionTimeout: 15000,
      ...config,
      cacheSettings: {
        ...config.cacheSettings,
        presences: {
          maxLifetime: Infinity,
          sweepInterval: 0,
          ...config.cacheSettings?.presences,
        },
        users: {
          maxLifetime: 0,
          sweepInterval: 0,
          ...config.cacheSettings?.users,
        },
      },
      auth: {
        authorizationCode: async () => consoleQuestion('Please enter an authorization code: '),
        checkEULA: true,
        killOtherTokens: true,
        createLauncherSession: false,
        authClient: 'fortniteAndroidGameClient',
        ...config.auth,
      },
      partyConfig: {
        // Preserve access through the public, mutable Enums object.
        // eslint-disable-next-line import-x/no-named-as-default-member
        privacy: Enums.PartyPrivacy.PUBLIC,
        joinConfirmation: false,
        joinability: 'OPEN',
        maxSize: 16,
        chatEnabled: true,
        discoverability: 'ALL',
        ...config.partyConfig,
      },
    };

    for (const key of ['xmppConnectionRetryBackoff', 'stompConnectionRetryBackoff'] as const) {
      const backoff = this.config[key];
      if (!Array.isArray(backoff) || backoff.length === 0) {
        throw new TypeError(`${key} must be a non-empty array of delays in milliseconds`);
      }
      for (const delay of backoff) {
        if (!Number.isInteger(delay) || delay < 0 || delay > 2147483647) {
          throw new RangeError(`${key} delays must be integers between 0 and 2147483647 milliseconds`);
        }
      }
    }

    this.timeouts = new Set();
    this.intervals = new Set();

    this.auth = new Auth(this);
    this.http = new Http(this);
    this.xmpp = new XMPP(this);
    this.stomp = new STOMP(this);
    this.eosParty = new EOSPartyManager(this);

    this.partyLock = new AsyncLock();
    this.cacheLock = new AsyncLock();

    this.isReady = false;

    this.friend = new FriendManager(this);
    this.user = new UserManager(this);

    this.party = undefined;
    this.chat = new ChatManager(this);
    this.tournaments = new TournamentManager(this);
    this.lastPartyMemberMeta = this.config.defaultPartyMemberMeta;

    this.stw = new STWManager(this);
  }

  // Events
  public on<U extends keyof ClientEvents>(event: U, listener: ClientEvents[U]): this {
    return super.on(event, listener);
  }

  public once<U extends keyof ClientEvents>(event: U, listener: ClientEvents[U]): this {
    return super.once(event, listener);
  }

  public emit<U extends keyof ClientEvents>(event: U, ...args: Parameters<ClientEvents[U]>): boolean {
    return super.emit(event, ...args);
  }

  /* -------------------------------------------------------------------------- */
  /*                           CLIENT LOGIN AND LOGOUT                          */
  /* -------------------------------------------------------------------------- */

  /**
   * Logs the client in.
   * A valid authentication method must be provided in the client's config.
   * By default, there will be a console prompt asking for an authorization code
   * @throws {EpicgamesAPIError}
   */
  public async login() {
    const lifecycle = ++this.auth.lifecycle;
    this.isReady = false;
    this.auth.clearRefreshTimeouts();
    const ensureActive = () => {
      if (lifecycle !== this.auth.lifecycle) throw new Error('Client login cancelled');
    };
    this.partyRecovery = undefined;
    await this.auth.authenticate();
    ensureActive();
    await this.user.fetchSelf();
    ensureActive();

    this.initCacheSweeping();

    this.cacheLock.lock();
    try {
      await Promise.all([
        this.config.connectToXMPP && this.xmpp.connect(),
        this.config.connectToSTOMP && this.stomp.connect(),
      ]);
      if (this.config.fetchFriends) await this.updateCaches();
    } finally {
      this.cacheLock.unlock();
    }
    ensureActive();

    if (!this.config.disablePartyService) {
      if (this.config.partyBuildId === undefined) await this.fetchPartyBuildId();
      ensureActive();
      await this.initParty(this.config.createParty, this.config.forceNewParty);
      ensureActive();
    }

    if (this.xmpp.isConnected && this.stomp.isConnected) await this.setStatus();
    ensureActive();

    this.isReady = true;
    this.emit('ready');

    if (this.statusUpdateTimer) {
      this.clearInterval(this.statusUpdateTimer);
      this.statusUpdateTimer = undefined;
    }

    if (this.config.statusUpdateInterval > 0 && this.stomp.isConnected) {
      this.statusUpdateTimer = this.setInterval(async () => {
        if (!this.isReady || !this.stomp.isConnected) return;

        try {
          await this.setStatus();
        } catch (error: unknown) {
          this.debug(`[Status] Refresh failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }, this.config.statusUpdateInterval);
    }
  }

  /**
   * Logs out, clears local state, and emits `disconnected` even if token revocation fails.
   */
  public async logout() {
    this.auth.lifecycle += 1;
    this.invalidateFortniteVersion();
    this.auth.clearRefreshTimeouts();
    this.partyRecovery = undefined;
    if (this.statusUpdateTimer) {
      this.clearInterval(this.statusUpdateTimer);
      this.statusUpdateTimer = undefined;
    }
    this.isReady = false;
    this.xmpp.disconnect();
    this.stomp.disconnect();
    this.destroy();
    this.party = undefined;
    try {
      await this.auth.revokeAllTokens();
    } finally {
      this.emit('disconnected');
    }
  }

  /**
   * Restarts the client
   */
  public async restart() {
    const refreshToken = this.auth.sessions.get(AuthSessionStoreKey.Fortnite)?.refreshToken;
    await this.logout();

    this.config.auth.refreshToken = refreshToken;
    await this.login();
    this.config.auth.refreshToken = undefined;
  }

  /**
   * Initializes {@link Client#party}
   * @param createNew Whether to create a new party
   * @param forceNew Whether to force create a new party
   */
  public async initParty(createNew = true, forceNew = true) {
    this.party = await this.getClientParty();

    if (!forceNew && this.party) {
      try {
        const { publicConnectionId } = this.requireEOSPartyConnections();
        await this.eosParty.connect(this.party.eosId, publicConnectionId);
        this.startEOSPartyKeepAlive(this.party.eosId);
        return;
      } catch (error) {
        if (!createNew || !(error instanceof EpicgamesAPIError) || error.httpStatus !== 404) throw error;
        this.party = undefined;
      }
    }

    if (createNew) {
      if (this.party) await this.party.leave(false);
      else await this.destroyParty();

      await this.createParty();
    }
  }

  /**
   * Restores a previously existing party, creating one with client defaults if it is gone.
   */
  public async recoverParty(hadParty: boolean) {
    if (!hadParty || this.config.disablePartyService) return;
    if (!this.xmpp.isConnected || !this.stomp.isConnected || !this.stomp.publicConnectionId || !this.stomp.privateConnectionId) return;

    if (!this.partyRecovery) {
      const recovery = this.initParty(true, false).finally(() => {
        if (this.partyRecovery === recovery) this.partyRecovery = undefined;
      });
      this.partyRecovery = recovery;
    }
    await this.partyRecovery;
  }

  /**
   * Waits until the client is ready
   * @param timeout How long to wait for until an error is thrown
   */
  public async waitUntilReady(timeout = 10000) {
    if (this.isReady) return;
    this.setMaxListeners(this.getMaxListeners() + 1);
    try {
      await this.waitForEvent('ready', timeout);
    } finally {
      this.setMaxListeners(this.getMaxListeners() - 1);
    }
  }

  /**
   * Cleanup method
   */
  private destroy() {
    // Clear timeouts
    for (const interval of this.intervals) clearInterval(interval);
    for (const timeout of this.timeouts) clearTimeout(timeout);
    this.timeouts.clear();
    this.intervals.clear();

    // Clear remaining caches
    this.friend.list.clear();
    this.friend.pendingList.clear();
    this.user.blocklist.clear();
    this.user.cache.clear();
  }

  /**
   * Initializes the sweeping of cached objects
   */
  private initCacheSweeping() {
    const { cacheSettings } = this.config;

    const presenceCacheSettings = cacheSettings.presences;
    if (presenceCacheSettings && presenceCacheSettings.sweepInterval && presenceCacheSettings.sweepInterval > 0
      && presenceCacheSettings.maxLifetime > 0 && presenceCacheSettings.maxLifetime !== Infinity) {
      this.setInterval(this.sweepPresences.bind(this), presenceCacheSettings.sweepInterval);
    }

    const userCacheSettings = cacheSettings.users;
    if (userCacheSettings && userCacheSettings.sweepInterval && userCacheSettings.sweepInterval > 0
      && userCacheSettings.maxLifetime > 0 && userCacheSettings.maxLifetime !== Infinity) {
      this.setInterval(this.sweepUsers.bind(this), userCacheSettings.sweepInterval);
    }
  }

  /**
   * Updates the client's caches
   */
  public async updateCaches() {
    const friendsSummary = await this.http.epicgamesRequest({
      url: `${Endpoints.FRIENDS}/${this.user.self!.id}/summary`,
    }, AuthSessionStoreKey.Fortnite);

    this.friend.list.clear();
    this.friend.pendingList.clear();
    this.user.blocklist.clear();

    // The HTTP response is dynamically typed.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    friendsSummary.friends.forEach((f: any) => {
      this.friend.list.set(f.accountId, new Friend(this, { ...f, id: f.accountId }));
    });

    // The HTTP response is dynamically typed.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    friendsSummary.incoming.forEach((f: any) => {
      this.friend.pendingList.set(f.accountId, new IncomingPendingFriend(this, { ...f, id: f.accountId }));
    });

    // The HTTP response is dynamically typed.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    friendsSummary.outgoing.forEach((f: any) => {
      this.friend.pendingList.set(f.accountId, new OutgoingPendingFriend(this, { ...f, id: f.accountId }));
    });

    // The HTTP response is dynamically typed.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    friendsSummary.blocklist.forEach((u: any) => {
      this.user.blocklist.set(u.accountId, new BlockedUser(this, { ...u, id: u.accountId }));
    });

    const users = await this.user.fetchMultiple([
      ...this.friend.list.values(),
      ...this.friend.pendingList.values(),
      ...this.user.blocklist.values(),
    ]
      .filter((u) => !!u.id)
      .map((u) => u.id));

    users.forEach((u) => {
      this.friend.list.get(u.id)?.update(u);
      this.friend.pendingList.get(u.id)?.update(u);
      this.user.blocklist.get(u.id)?.update(u);
    });
  }

  /**
   * Removes presences from the client's cache that are older than the max lifetime
   * @param maxLifetime How old a presence cache entry must be before it can be sweeped (in seconds)
   * @returns The amount of presences sweeped
   */
  public sweepPresences(maxLifetime = this.config.cacheSettings.presences?.maxLifetime) {
    if (typeof maxLifetime !== 'number') {
      throw new TypeError('maxLifetime must be typeof number');
    }

    let presences = 0;
    for (const friend of this.friend.list.values()) {
      if (typeof friend.presence?.receivedAt !== 'undefined' && Date.now() - friend.presence.receivedAt.getTime() > maxLifetime * 1000) {
        delete friend.presence;
        presences += 1;
      }
    }

    return presences;
  }

  /**
   * Removes users from the client's cache that are older than the max lifetime
   * @param maxLifetime How old a user cache entry must be before it can be sweeped (in seconds)
   * @returns The amount of users sweeped
   */
  public sweepUsers(maxLifetime = this.config.cacheSettings.users?.maxLifetime) {
    if (typeof maxLifetime !== 'number') {
      throw new TypeError('maxLifetime must be typeof number');
    }

    let users = 0;
    for (const user of this.user.cache.values()) {
      if (Date.now() - user.cachedAt > maxLifetime * 1000) {
        this.user.cache.delete(user.id);
        users += 1;
      }
    }

    return users;
  }

  /* -------------------------------------------------------------------------- */
  /*                                    UTIL                                    */
  /* -------------------------------------------------------------------------- */

  /**
   * Wait until an event is emitted
   * @param event The event that will be waited for
   * @param timeout The timeout (in milliseconds)
   * @param filter The filter for the event
   */
  public waitForEvent<U extends keyof ClientEvents>(
    event: U,
    timeout = 5000,

    filter?: (...args: Parameters<ClientEvents[U]>) => boolean,
  ): Promise<Parameters<ClientEvents[U]>> {
    return new Promise<Parameters<ClientEvents[U]>>((res, rej) => {
      // The listener can run before the timeout is assigned.
      // eslint-disable-next-line prefer-const
      let rejectionTimeout: NodeJS.Timeout;

      // EventEmitter's generic listener accepts the original dynamically typed argument list.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const handler = (...data: any) => {
        if (!filter || filter(...data)) {
          this.removeListener(event, handler);
          if (rejectionTimeout) clearTimeout(rejectionTimeout);
          res(data);
        }
      };

      this.on(event, handler);

      const err = new EventTimeoutError(event, timeout);
      rejectionTimeout = setTimeout(() => {
        this.removeListener(event, handler);
        rej(err);
      }, timeout);
    });
  }

  /**
   * Waits for a friend to be added to the client's cache
   * @param id The friend's account ID
   */
  public async waitForFriend(id: string) {
    const cachedFriend = this.friend.list.get(id);
    if (cachedFriend) return cachedFriend;

    try {
      this.setMaxListeners(this.getMaxListeners() + 1);
      const friend = await this.waitForEvent('friend:added', 5000, (f) => f.id === id);
      return friend[0];
    } catch {
      return undefined;
    } finally {
      this.setMaxListeners(this.getMaxListeners() - 1);
    }
  }

  /**
   * Sets a timeout that will be automatically cancelled if the client is logged out
   * @param fn Function to execute
   * @param delay Time to wait before executing (in milliseconds)
   * @param args Arguments for the function
   */

  // Preserve the existing permissive timer callback and argument contract.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  public setTimeout(fn: (...args: any) => any, delay: number, ...args: any) {
    const timeout = setTimeout(() => {
      fn(args);
      this.timeouts.delete(timeout);
    }, delay);
    this.timeouts.add(timeout);
    return timeout;
  }

  /**
   * Clears a timeout
   * @param timeout Timeout to cancel
   */

  public clearTimeout(timeout: NodeJS.Timeout) {
    clearTimeout(timeout);
    this.timeouts.delete(timeout);
  }

  /**
   * Sets an interval that will be automatically cancelled if the client is logged out
   * @param fn Function to execute
   * @param delay Time to wait between executions (in milliseconds)
   * @param args Arguments for the function
   */

  // Preserve the existing permissive timer callback and argument contract.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  public setInterval(fn: (...args: any) => any, delay: number, ...args: any) {
    const interval = setInterval(fn, delay, ...args);
    this.intervals.add(interval);
    return interval;
  }

  /**
   * Clears an interval.
   * @param interval Interval to cancel
   */

  public clearInterval(interval: NodeJS.Timeout) {
    clearInterval(interval);
    this.intervals.delete(interval);
  }

  public static consoleQuestion(question: string) {
    return consoleQuestion(question);
  }

  /**
   * Debug a message using the methods set in the client config
   * @param message Text to debug
   * @param type Debug type (regular, http or xmpp)
   */
  public debug(message: string, type: 'regular' | 'http' | 'xmpp' | 'stomp' = 'regular') {
    switch (type) {
      case 'regular':
        if (typeof this.config.debug === 'function') this.config.debug(message);
        break;
      case 'http':
        if (typeof this.config.httpDebug === 'function') this.config.httpDebug(message);
        break;
      case 'xmpp':
        if (typeof this.config.xmppDebug === 'function') this.config.xmppDebug(message);
        break;
      case 'stomp':
        if (typeof this.config.stompDebug === 'function') this.config.stompDebug(message);
        break;
    }
  }

  /* -------------------------------------------------------------------------- */
  /*                                   STATUS                                   */
  /* -------------------------------------------------------------------------- */

  /**
   * Sets the clients status
   * @param status The status
   * @param onlineType The presence's online type (eg "away")
   * @throws {FriendNotFoundError} The user does not exist or is not friends with the client
   */
  public async setStatus(status?: string, onlineType?: PresenceOnlineType) {
    if (status) this.config.defaultStatus = status;
    if (onlineType) this.config.defaultOnlineType = onlineType;

    let props: EOSPresencePropsInGame = {
      EOS_Platform: this.config.platform,
      EOS_IntegratedPlatform: 'EGS',
      EOS_OnlinePlatformType: '100',
      EOS_ProductVersion: '++Fortnite+Release-00.00-CL-00000000',
      EOS_ProductName: 'Fortnite',
      EOS_Session: '{"version":3}',
      EOS_Lobby: '{"version":3}',
    };

    if (this.party) {
      props = {
        ...props,
        FortBasicInfo: FriendPresence.stringifyPropsValue({ homeBaseRating: 0 }),
        FortLFG: 'i0',
        FortPartySize: `i${this.party.size}`,
        FortSubGame: 'i1',
        IslandCode: `s${this.party.playlist?.linkId?.mnemonic || ''}`,
        IsInZone: 'bfalse',
        FortGameplayStats: FriendPresence.stringifyPropsValue({
          state: '',
          playlist: 'None',
          numKills: 0,
          bFellToDeath: false,
        }),
        SocialStatus: FriendPresence.stringifyPropsValue({
          attendingSocialEventIds: [],
        }),
        InUnjoinableMatch: 'bfalse',
      };

      const partyPrivacy = this.party.config.privacy;
      if (
        partyPrivacy.presencePermission === 'Anyone'
        || (partyPrivacy.presencePermission === 'Leader' && this.party.me?.isLeader)
      ) {
        props['party.joininfodata.286331153'] = FriendPresence.stringifyPropsValue({
          sDN: this.user.self?.displayName,
          sP: this.config.platform,
          p: this.party.id,
          d: 'Fortnite',
          b: this.config.partyBuildId,
          f: 6,
          nAR: 0,
          pc: this.party.members.size,
        });
      } else {
        props['party.joininfodata.286331153'] = FriendPresence.stringifyPropsValue({
          bIsPrivate: true,
        });
      }
    }

    await this.stomp.patchPresence(
      status || this.config.defaultStatus || (this.party && `Lobby - ${this.party.size} / ${this.party.maxSize}`) || 'Playing Battle Royale',
      props,
      onlineType || this.config.defaultOnlineType,
    );

    await this.stomp.patchInternalPresence(onlineType || this.config.defaultOnlineType, this.party);
  }

  /**
   * Resets the client's status and online type
   */
  public async resetStatus() {
    this.config.defaultStatus = undefined;
    this.config.defaultOnlineType = 'online';

    return this.setStatus();
  }

  /* -------------------------------------------------------------------------- */
  /*                                   PARTIES                                  */
  /* -------------------------------------------------------------------------- */

  /**
   * Sends a party invitation to a friend
   * @param friend The friend that will receive the invitation
   * @throws {FriendNotFoundError} The user does not exist or is not friends with the client
   * @throws {PartyAlreadyJoinedError} The user is already a member of this party
   * @throws {PartyMaxSizeReachedError} The party reached its max size
   * @throws {PartyNotFoundError} The client is not in party
   * @throws {EpicgamesAPIError}
   */
  public async invite(friend: string) {
    if (!this.party) throw new PartyNotFoundError();

    return this.party.invite(friend);
  }

  /**
   * Joins an EOS Party v2 social party by EOS ID or linked lobby ID.
   * @param fnIdOrEOSId The EOS Party ID or Fortnite lobby ID
   */
  public async joinParty(fnIdOrEOSId: string): Promise<void> {
    const eosPartyId = toEOSPartyId(fnIdOrEOSId);
    const { privateConnectionId, publicConnectionId } = this.requireEOSPartyConnections();
    if (this.config.partyBuildId === undefined) await this.fetchPartyBuildId();

    if (this.party) await this.party.leave(false);
    this.partyLock.lock();

    try {
      await this.eosParty.join(eosPartyId, privateConnectionId);
      await this.eosParty.connect(eosPartyId, publicConnectionId);

      const fnPartyData = await this.eosParty.joinLobby(
        eosPartyId,
        toFortniteLobbyId(eosPartyId, this.config.partyBuildId),
        this.resolvePartyConfig(),
      );

      const eosPartyData = await this.eosParty.getParty(eosPartyId);

      this.party = new ClientParty(this, fnPartyData, eosPartyData);
      await this.party.updateMemberBasicInfo();

      await this.setStatus();
      this.startEOSPartyKeepAlive(eosPartyId);
    } catch (error) {
      await this.destroyParty();

      throw error;
    } finally {
      this.partyLock.unlock();
    }
  }

  /**
   * Creates a linked EOS social party and Fortnite lobby.
   */
  public async createParty(config?: FortnitePartyConfig): Promise<void> {
    const { privateConnectionId, publicConnectionId } = this.requireEOSPartyConnections();
    if (this.config.partyBuildId === undefined) await this.fetchPartyBuildId();

    const partyConfig = this.resolvePartyConfig(config);

    if (this.party) await this.party.leave(false);

    this.partyLock.lock();
    try {
      const eosPartyData = await this.eosParty.create(privateConnectionId, {
        joinability: partyConfig.privacy.partyType === 'Private' ? 'INVITE_ONLY' : 'OPEN',
        max_size: partyConfig.maxSize,
      });

      await this.eosParty.connect(eosPartyData.id, publicConnectionId);
      const fnPartyData = await this.eosParty.joinLobby(
        eosPartyData.id,
        toFortniteLobbyId(eosPartyData.id, this.config.partyBuildId),
        partyConfig,
      );

      this.party = new ClientParty(this, fnPartyData, eosPartyData);

      const privacy = await this.party.setPrivacy(partyConfig.privacy, false);
      await this.party.sendPatch({ ...this.party.meta.schema, ...privacy.updated }, privacy.deleted);

      await this.setStatus();
      this.startEOSPartyKeepAlive(eosPartyData.id);
    } catch (error) {
      await this.destroyParty();

      throw error;
    } finally {
      this.partyLock.unlock();
    }
  }

  /**
   * Leaves the current party.
   * @param createNew Whether to create a replacement party
   * @throws {PartyNotFoundError} The client is not in a party
   */
  public async leaveParty(createNew = true) {
    if (!this.party) throw new PartyNotFoundError();
    return this.party.leave(createNew);
  }

  /**
   * Leaves the current EOS and / or Fortnite party even if the local state was lost
   */
  public async destroyParty() {
    const [fnState, eosState] = await Promise.all([
      this.http.epicgamesRequest<{ current?: { id: string }[] }>({
        method: 'GET',
        url: `${Endpoints.BR_PARTY}/user/${this.user.self!.id}`,
      }, AuthSessionStoreKey.Fortnite),
      this.eosParty.getUserState(),
    ]);

    if (fnState.current?.[0]) {
      try {
        await this.http.epicgamesRequest({
          method: 'DELETE',
          url: `${Endpoints.BR_PARTY}/parties/${fnState.current[0].id}/members/${this.user.self!.id}`,
        }, AuthSessionStoreKey.Fortnite);
      } catch (error) {
        if (!(error instanceof EpicgamesAPIError)) throw error;
        if (error.httpStatus !== 404) throw error;
      }
    }

    if (eosState.current) {
      try {
        await this.eosParty.removeMember(eosState.current.id);
      } catch (error) {
        if (!(error instanceof EpicgamesAPIError)) throw error;
        if (error.httpStatus !== 404) throw error;
      }
    }

    this.party = undefined;
  }

  /**
   * Sends a party join request to a friend.
   * @param friend The friend that will receive the request
   * @throws {FriendNotFoundError} The user does not exist or is not friends with the client
   * @throws {EpicgamesAPIError}
   */
  public async sendRequestToJoin(friend: string) {
    const resolvedFriend = this.friend.list.get(friend)
      || this.friend.list.find((candidate: Friend) => candidate.displayName === friend);
    if (!resolvedFriend) throw new FriendNotFoundError(friend);

    await this.eosParty.sendJoinRequest(resolvedFriend.id);

    return new SentPartyJoinRequest(this, this.user.self!, resolvedFriend, {
      sent_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 60000).toISOString(),
    });
  }

  /**
   * Fetches the client's party
   * @throws {EpicgamesAPIError}
   */
  public async getClientParty() {
    const state = await this.eosParty.getUserState();
    if (!state.current) return undefined;

    try {
      const lobby = await this.getRawFortniteParty(toFortniteLobbyId(state.current.id, this.config.partyBuildId));
      const party = new ClientParty(this, lobby, state.current);
      await party.updateMemberBasicInfo();

      return party;
    } catch (error) {
      if (error instanceof PartyNotFoundError) return undefined;
      throw error;
    }
  }

  /**
   * Fetches raw Fortnite lobby data by Fortnite lobby
   * @param id The Fortnite lobby ID
   * @throws {PartyNotFoundError} The party wasn't found
   * @throws {PartyPermissionError} The party cannot be fetched due to a permission error
   * @throws {EpicgamesAPIError}
   */
  public async getRawFortniteParty(id: string): Promise<FortnitePartyData> {
    try {
      const party = await this.http.epicgamesRequest<FortnitePartyData>({
        method: 'GET',
        url: `${Endpoints.BR_PARTY}/parties/${id}`,
      }, AuthSessionStoreKey.Fortnite);

      return party;
    } catch (e) {
      if (e instanceof EpicgamesAPIError) {
        if (e.code === 'errors.com.epicgames.social.party.party_not_found') {
          throw new PartyNotFoundError();
        }

        if (e.code === 'errors.com.epicgames.social.party.party_query_forbidden') {
          throw new PartyPermissionError();
        }
      }

      throw e;
    }
  }

  /**
   * Fetches a party by its Fortnite lobby or EOS Party ID
   * @param fnOrEOSId The Fortnite lobby ID or EOS Party ID
   * @throws {PartyNotFoundError} The party wasn't found
   * @throws {PartyPermissionError} The party cannot be fetched due to a permission error
   * @throws {EpicgamesAPIError}
   */
  public async getParty(fnOrEOSId: string): Promise<Party> {
    const fnPartyData = await this.getRawFortniteParty(fnOrEOSId);

    let eosPartyData: EOSPartyData;
    try {
      eosPartyData = await this.eosParty.getParty(toEOSPartyId(fnPartyData.id));
    } catch (error) {
      if (error instanceof EpicgamesAPIError) {
        if (error.code === 'errors.com.epicgames.social.party.party_not_found') throw new PartyNotFoundError();
        if (error.code === 'errors.com.epicgames.social.party.party_query_forbidden') throw new PartyPermissionError();
      }
      throw error;
    }

    const party = new Party(this, fnPartyData, eosPartyData);
    await party.updateMemberBasicInfo();

    return party;
  }

  private requireEOSPartyConnections() {
    const { publicConnectionId, privateConnectionId } = this.stomp;
    if (!this.stomp.isConnected || !publicConnectionId || !privateConnectionId || !this.xmpp.JID) {
      throw new Error('EOS party operations require connected STOMP and XMPP transports');
    }

    return { publicConnectionId, privateConnectionId };
  }

  private resolvePartyConfig(options?: FortnitePartyOptions): FortnitePartyConfig {
    const configured = { ...this.config.partyConfig, ...options };

    return {
      type: 'DEFAULT',
      subType: 'default',
      joinability: configured.joinability ?? 'OPEN',
      discoverability: configured.discoverability ?? 'ALL',
      maxSize: configured.maxSize ?? 16,
      inviteTtl: configured.inviteTtl ?? 3600,
      intentionTtl: configured.intentionTtl ?? 60,
      joinConfirmation: configured.joinConfirmation ?? false,
      // Preserve access through the public, mutable Enums object.
      // eslint-disable-next-line import-x/no-named-as-default-member
      privacy: configured.privacy ?? Enums.PartyPrivacy.PUBLIC,
    };
  }

  private startEOSPartyKeepAlive(eosPartyId: string) {
    if (this.eosPartyKeepAliveTimer) this.clearInterval(this.eosPartyKeepAliveTimer);

    const timer = this.setInterval(async () => {
      if (this.party?.eosId !== eosPartyId || !this.party.me) {
        this.clearInterval(timer);
        if (this.eosPartyKeepAliveTimer === timer) this.eosPartyKeepAliveTimer = undefined;
        return;
      }

      try {
        await this.eosParty.keepAlive(eosPartyId);
      } catch (error: unknown) {
        if (error instanceof EpicgamesAPIError && error.httpStatus === 404) {
          if (this.eosPartyKeepAliveTimer !== timer) return;
          this.clearInterval(timer);
          this.eosPartyKeepAliveTimer = undefined;
          if (this.party?.eosId !== eosPartyId) return;
          this.party = undefined;

          try {
            await this.initParty(this.config.createParty, false);
            if (!this.party) await this.setStatus();
          } catch (recoveryError: unknown) {
            this.debug(`[EOS Party] Keepalive recovery failed: ${recoveryError instanceof Error ? recoveryError.message : String(recoveryError)}`);
          }
          return;
        }
        if (error instanceof RetryAbandonedError) return;
        this.debug(`[EOS Party] Keepalive failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }, 60000);

    this.eosPartyKeepAliveTimer = timer;
  }

  /**
   * Fetches the current Fortnite party build ID from matchmaking.
   * @throws {EpicgamesAPIError}
   */
  public async fetchPartyBuildId(): Promise<string> {
    const matchmaking: FortniteMatchmakingResponse = await this.http.epicgamesRequest({
      method: 'POST',
      url: Endpoints.BR_MATCHMAKING_REQUEST,
      headers: {
        'Content-Type': 'application/json',
      },
      data: {
        criteria: [],
        openPlayersRequired: 1,
        buildUniqueId: '',
        maxResults: 1,
      },
    }, AuthSessionStoreKey.Fortnite);

    const buildUniqueId = matchmaking?.[0]?.buildUniqueId;
    if (typeof buildUniqueId !== 'string' && typeof buildUniqueId !== 'number') {
      throw new Error('Matchmaking response did not contain a party build ID');
    }

    const netCL = String(buildUniqueId);
    if (netCL.length === 0) {
      throw new Error('Matchmaking response contained an empty party build ID');
    }

    this.config.partyBuildId = `1:3:${netCL}`;
    return this.config.partyBuildId;
  }

  /* -------------------------------------------------------------------------- */
  /*                                  FORTNITE                                  */
  /* -------------------------------------------------------------------------- */

  /**
   * Fetches Epic's current Fortnite build information without changing the configured version.
   * @throws {AxiosError}
   */
  public async getFortniteVersion(): Promise<FortniteVersionResponse> {
    return this.http.request<FortniteVersionResponse>({
      method: 'GET',
      url: Endpoints.FORTNITE_VERSION,
    });
  }

  /**
   * Discards the automatically populated version and associated Discover access.
   * The next version-dependent call resolves it again. Explicit versions stay pinned.
   */
  public invalidateFortniteVersion() {
    if (this.fortniteVersionExpiresAt !== undefined) {
      this.config.fortniteVersion = undefined;
      this.fortniteVersionExpiresAt = undefined;
    }

    this.discoveryAccess = undefined;
  }

  private async populateFortniteVersion(): Promise<FortniteVersionResponse> {
    if (this.fortniteVersionExpiresAt !== undefined && Date.now() >= this.fortniteVersionExpiresAt) {
      this.invalidateFortniteVersion();
    }

    if (!this.config.fortniteVersion) {
      this.config.fortniteVersion = await this.getFortniteVersion();
      this.fortniteVersionExpiresAt = Date.now() + 60 * 60 * 1000;
    }

    return this.config.fortniteVersion;
  }

  /**
   * Fetches the current Fortnite server status (lightswitch)
   * @throws {EpicgamesAPIError}
   */
  public async getFortniteServerStatus(): Promise<FortniteServerStatus> {
    const fortniteServerStatus = await this.http.epicgamesRequest({
      method: 'GET',
      url: Endpoints.BR_SERVER_STATUS,
    }, AuthSessionStoreKey.Fortnite);

    return new FortniteServerStatus(this, fortniteServerStatus[0]);
  }

  /**
   * Fetches the current epicgames server status (https://status.epicgames.com/)
   * @throws {AxiosError}
   */
  public async getEpicgamesServerStatus(): Promise<EpicgamesServerStatus> {
    const epicgamesServerStatus = await this.http.request({
      method: 'GET',
      url: Endpoints.SERVER_STATUS_SUMMARY,
    });

    if (!epicgamesServerStatus) {
      throw new Error('Request returned an empty body');
    }

    return new EpicgamesServerStatus(this, epicgamesServerStatus);
  }

  /**
   * Fetches the current Fortnite storefronts
   * @param language The language
   * @throws {EpicgamesAPIError}
   */
  public async getStorefronts(language: Language = 'en') {
    const store = await this.http.epicgamesRequest({
      method: 'GET',
      url: `${Endpoints.BR_STORE}?lang=${language}`,
    }, AuthSessionStoreKey.Fortnite);

    return store.storefronts;
  }

  /**
   * Downloads a blurl stream (eg a radio station stream or a news video)
   * @param id The stream ID
   * @throws {AxiosError}
   */
  public async downloadBlurlStream(id: string): Promise<BlurlStream> {
    const blurlFile = await this.http.request({
      method: 'GET',
      url: `${Endpoints.BR_STREAM}/${id}/master.blurl`,
      responseType: 'arraybuffer',
    });

    const streamData: BlurlStreamData = await parseBlurlStream(blurlFile);

    const streamMetaData = {
      subtitles: streamData.subtitles ? JSON.parse(streamData.subtitles) : {},
      ucp: streamData.ucp,
      audioonly: !!streamData.audioonly,
      aspectratio: streamData.aspectratio,
      partysync: !!streamData.partysync,
      lrcs: streamData.lrcs ? JSON.parse(streamData.lrcs) : {},
      duration: streamData.duration,
    };

    const languageStreams = (streamData.playlists.filter((p) => p.type === 'master') as BlurlStreamMasterPlaylistData[]).map((s) => {
      let baseURL = s.url.match(/.+\//)?.[0];
      if (baseURL && !baseURL.endsWith('/')) baseURL += '/';

      const data = parseM3U8File(s.data);

      // The playlist parser returns dynamically typed stream entries.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let variants = data.streams.map((ss: any) => ({
        data: {
          codecs: ss.data.CODECS?.split(',') || [],
          bandwidth: parseInt(ss.data.BANDWIDTH, 10),
          resolution: ss.data.RESOLUTION,
        },
        type: ss.data.RESOLUTION ? 'video' : 'audio',
        url: `${baseURL || ''}${ss.url}`,
        stream: streamData.playlists
          .find((p) => p.type === 'variant' && p.rel_url === ss.url)?.data.split(/\n/)
          .map((l) => (!l.startsWith('#') && l.length > 0 ? `${baseURL || ''}${l}` : l))
          .join('\n')
          .replace(/init_/g, `${baseURL || ''}init_`),
      }));

      if (!streamMetaData.audioonly) {
        // The parser's dynamically typed result propagates to variants.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const audioStreamUrl = variants.find((v: any) => v.type === 'audio')?.url;

        if (audioStreamUrl) {
          // The parser's dynamically typed result propagates to variants.
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          variants = variants.map((v: any) => ({
            ...v,
            stream: Buffer.from(v.type !== 'video' ? v.stream : v.stream.replace('#EXTINF:', '#EXT-X-STREAM-INF:AUDIO="group_audio"\n'
            + `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="group_audio",NAME="audio",DEFAULT=YES,URI="${audioStreamUrl}"\n#EXTINF:`), 'utf8'),
          }));
        }
      }

      return {
        language: s.language,
        url: s.url,
        variants,
      };
    });

    return {
      languages: languageStreams,
      data: streamMetaData,
    };
  }

  /* -------------------------------------------------------------------------- */
  /*                           FORTNITE BATTLE ROYALE                           */
  /* -------------------------------------------------------------------------- */

  /**
   * Lists Fortnite ranked tracks, including past seasons when no filters are specified.
   * @param options Filter by Epic ranking type or by tracks ending after a given date
   * @throws {EpicgamesAPIError}
   */
  public async getRankedTracks(options: { rankingType?: string; endsAfter?: Date } = {}): Promise<RankedTrack[]> {
    return this.http.epicgamesRequest<RankedTrack[]>({
      method: 'GET',
      url: `${Endpoints.RANKED}/tracks/query`,
      params: { rankingType: options.rankingType, endsAfter: options.endsAfter?.toISOString() },
    }, AuthSessionStoreKey.Fortnite);
  }

  /**
   * Lists the ranked tracks active at a given instant.
   * @param at Defaults to the current time
   * @throws {EpicgamesAPIError}
   */
  public async getActiveRankedTracks(at = new Date()): Promise<RankedTrack[]> {
    return this.http.epicgamesRequest<RankedTrack[]>({
      method: 'GET',
      url: `${Endpoints.RANKED}/tracks/activeBy/${at.toISOString()}`,
    }, AuthSessionStoreKey.Fortnite);
  }

  /**
   * Fetches a player's ranked progress across modes and seasons in one request.
   * Match each trackguid with {@link Client#getRankedTracks} for season dates.
   * @param user Epic account ID or display name
   * @param endsAfter Only include tracks ending after this date
   * @throws {UserNotFoundError} The display name could not be resolved
   * @throws {EpicgamesAPIError}
   */
  public async getRankedProgress(user: string, endsAfter?: Date): Promise<RankedProgress[]> {
    const accountId = await this.user.resolveId(user);
    return this.http.epicgamesRequest<RankedProgress[]>({
      method: 'GET',
      url: `${Endpoints.RANKED}/trackprogress/${encodeURIComponent(accountId)}`,
      params: { endsAfter: endsAfter?.toISOString() },
    }, AuthSessionStoreKey.Fortnite);
  }

  public async getBRStats(user: string, startTime?: number, endTime?: number): Promise<Stats>;

  public async getBRStats(user: string[], startTime?: number, endTime?: number, stats?: string[]): Promise<Stats[]>;

  /**
   * Fetches Battle Royale v2 stats for one or multiple players
   * @param user The id(s) or display name(s) of the user(s)
   * @param startTime The timestamp in seconds to start fetching stats from, can be null/undefined for lifetime
   * @param endTime The timestamp in seconds to stop fetching stats from, can be undefined for lifetime
   * @param stats An array of stats keys. Required if you want to get the stats of multiple users at once (If not, ignore this)
   * @throws {UserNotFoundError} The user wasn't found
   * @throws {StatsPrivacyError} The user set their stats to private
   * @throws {TypeError} You must provide an array of stats keys for multiple user lookup
   * @throws {EpicgamesAPIError}
   */
  public async getBRStats(user: string | string[], startTime?: number, endTime?: number, stats: string[] = []): Promise<Stats | Stats[] | undefined> {
    const params = [];
    if (startTime) params.push(`startTime=${startTime}`);
    if (endTime) params.push(`endTime=${endTime}`);
    const query = params[0] ? `?${params.join('&')}` : '';

    if (typeof user === 'string') {
      const resolvedUser = await this.user.fetch(user);
      if (!resolvedUser) throw new UserNotFoundError(user);

      let statsResponse;
      try {
        statsResponse = await this.http.epicgamesRequest({
          method: 'GET',
          url: `${Endpoints.BR_STATS_V2}/account/${resolvedUser.id}${query}`,
        }, AuthSessionStoreKey.Fortnite);
      } catch (e) {
        if (e instanceof EpicgamesAPIError) {
          throw new StatsPrivacyError(user);
        }

        throw e;
      }

      return new Stats(this, statsResponse, resolvedUser);
    }

    if (!stats[0]) {
      throw new TypeError('You need to provide an array of stats keys to fetch multiple user\'s stats');
    }

    const resolvedUsers = await this.user.fetchMultiple(user);

    const idChunks: string[][] = resolvedUsers
      .map((u) => u.id)
      .reduce((resArr: string[][], id, i) => {
        const chunkIndex = Math.floor(i / 51);

        if (!resArr[chunkIndex]) resArr[chunkIndex] = [];
        resArr[chunkIndex].push(id);
        return resArr;
      }, []);

    const statsResponses = await Promise.all(idChunks.map((c) => this.http.epicgamesRequest({
      method: 'POST',
      url: `${Endpoints.BR_STATS_V2}/query${query}`,
      headers: {
        'Content-Type': 'application/json',
      },
      data: {
        appId: 'fortnite',
        owners: c,
        stats,
      },
    }, AuthSessionStoreKey.Fortnite)));

    return statsResponses
      .flat(1)
      .map((r) => new Stats(this, r, resolvedUsers.find((u) => u.id === r.accountId)!));
  }

  /**
   * Fetches the current Battle Royale news
   * @param language The language of the news
   * @param customPayload Extra data to send in the request body for a personalized news response (battle pass level, country, etc)
   * @throws {EpicgamesAPIError}
   */
  // Preserve the permissive payload and response contract and access through the mutable Enums object.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any, import-x/no-named-as-default-member
  public async getBRNews(language = Enums.Language.ENGLISH, customPayload?: any): Promise<any> {
    const news = await this.http.epicgamesRequest({
      method: 'POST',
      url: Endpoints.BR_NEWS_MOTD,
      headers: {
        'Content-Type': 'application/json',
        'Accept-Language': language,
      },
      data: {
        parameters: {
          platform: 'Windows',
          language: 'en',
          ...customPayload,
        },
        tags: ['Product.BR'],
      },
    }, AuthSessionStoreKey.Fortnite);

    return news;
  }

  /**
   * Fetches data for a Support-A-Creator code
   * @param code The Support-A-Creator code (slug)
   * @throws {CreatorCodeNotFoundError} The Support-A-Creator code wasnt found
   * @throws {EpicgamesAPIError}
   */
  public async getCreatorCode(code: string): Promise<CreatorCode> {
    let codeResponse;
    try {
      codeResponse = await this.http.epicgamesRequest({
        method: 'GET',
        url: `${Endpoints.BR_SAC}/${encodeURIComponent(code)}`,
      }, AuthSessionStoreKey.FortniteClientCredentials);
    } catch (e) {
      if (e instanceof EpicgamesAPIError && e.code === 'errors.com.epicgames.ecommerce.affiliate.not_found') {
        throw new CreatorCodeNotFoundError(code);
      }

      throw e;
    }

    const owner = await this.user.fetch(codeResponse.id);
    return new CreatorCode(this, { ...codeResponse, owner });
  }

  /**
   * Fetches the current Fortnite Battle Royale radio stations
   * @throws {EpicgamesAPIError}
   */
  public async getRadioStations(): Promise<RadioStation[]> {
    const fortniteContent = await this.http.epicgamesRequest({
      method: 'GET',
      url: Endpoints.BR_NEWS,
    });

    const radioStations = fortniteContent.radioStations.radioStationList.stations;

    // The HTTP response is dynamically typed.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return radioStations.map((s: any) => new RadioStation(this, s));
  }

  /**
   * Fetches the current Battle Royale event flags
   * @param language The language
   * @throws {EpicgamesAPIError}
   */
  public async getBREventFlags(language: Language = 'en') {
    const eventFlags = await this.http.epicgamesRequest({
      method: 'GET',
      url: `${Endpoints.BR_EVENT_FLAGS}?lang=${language}`,
    }, AuthSessionStoreKey.Fortnite);

    return eventFlags;
  }

  /**
   * Fetches the Battle Royale account level for one or multiple users
   * @param user The id(s) and/or display name(s) of the user(s) to fetch the account level for
   * @param seasonNumber The season number (eg. 16, 17, 18)
   * @throws {UserNotFoundError} The user wasn't found
   * @throws {StatsPrivacyError} The user set their stats to private
   * @throws {EpicgamesAPIError}
   */
  public async getBRAccountLevel(user: string | string[], seasonNumber: number): Promise<BRAccountLevelData[]> {
    const users = Array.isArray(user) ? user : [user];
    const accountStats = await Promise.all(users.map((account) => this.getBRStats(account)));
    return accountStats.map((stats) => ({
      user: stats.user,
      level: stats.levelData[`s${seasonNumber}`] || { level: 0, progress: 0 },
    }));
  }

  /**
   * Fetches the storefront keychain
   * @throws {EpicgamesAPIError}
   */
  public async getStorefrontKeychain(): Promise<string[]> {
    const keychain = await this.http.epicgamesRequest({
      method: 'GET',
      url: Endpoints.BR_STORE_KEYCHAIN,
    }, AuthSessionStoreKey.Fortnite);

    return keychain;
  }

  /* -------------------------------------------------------------------------- */
  /*                              FORTNITE CREATIVE                             */
  /* -------------------------------------------------------------------------- */

  /**
   * Fetches a creative island by its code
   * @param code The island code
   * @throws {CreativeIslandNotFoundError} A creative island with the provided code does not exist
   * @throws {EpicgamesAPIError}
   */
  public async getCreativeIsland(code: string): Promise<CreativeIslandData> {
    const [island] = await this.getCreativeIslands([code]);
    if (!island) throw new CreativeIslandNotFoundError(code);

    return island;
  }

  /**
   * Looks up Creative islands in batches. Duplicate codes are requested once.
   * Epic may omit unavailable links and return the others in any order.
   * @param codes Island codes to resolve
   * @throws {EpicgamesAPIError}
   */
  public async getCreativeIslands(codes: string[]): Promise<CreativeIslandData[]> {
    const islands: CreativeIslandData[] = [];

    for (const batch of chunk([...new Set(codes)], 100)) {
      const links = await this.http.epicgamesRequest<CreativeIslandData[]>({
        method: 'POST',
        url: Endpoints.CREATIVE_ISLAND_LOOKUP,
        params: { ignoreFailures: true },
        headers: { 'Content-Type': 'application/json' },
        data: batch.map((mnemonic) => ({ mnemonic, type: '', filter: false, v: '' })),
      }, AuthSessionStoreKey.Fortnite);

      islands.push(...links);
    }

    return islands;
  }

  private async getCreativeDiscoveryAccessToken(stream: string) {
    const { token } = await this.http.epicgamesRequest<{ token: string }>({
      method: 'GET',
      url: `${Endpoints.CREATIVE_DISCOVERY_ACCESS}/${encodeURIComponent(stream)}`,
    }, AuthSessionStoreKey.Fortnite);

    return token;
  }

  /**
   * Fetches a Discover V2 surface as returned by Epic, including its first pages and pagination markers.
   * Use {@link Client#getCreativeIslands} to resolve selected link codes separately.
   * @param options Surface, region, language and platform to request
   * @throws {AuthenticationMissingError} The client is not logged in
   * @throws {EpicgamesAPIError}
   */
  public async getCreativeDiscoveryPanels(options: CreativeDiscoveryOptions = {}): Promise<CreativeDiscoverySurface> {
    const playerId = this.user.self?.id;
    if (!playerId) throw new AuthenticationMissingError(AuthSessionStoreKey.Fortnite);

    const { branch } = await this.populateFortniteVersion();
    const stream = `++Fortnite+${branch}`;
    const surfaceName = options.surfaceName ?? 'CreativeDiscoverySurface_Browse';

    const request = async (retry: boolean): Promise<CreativeDiscoverySurface> => {
      if (this.discoveryAccess?.stream !== stream) {
        const token = await this.getCreativeDiscoveryAccessToken(stream);
        this.discoveryAccess = { stream, token };
      }

      const access = this.discoveryAccess;
      try {
        return await this.http.epicgamesRequest<CreativeDiscoverySurface>({
          method: 'POST',
          url: `${Endpoints.CREATIVE_DISCOVERY}/${encodeURIComponent(surfaceName)}`,
          params: { appId: 'Fortnite', stream },
          headers: {
            'Content-Type': 'application/json',
            'X-Epic-Access-Token': access.token,
          },
          data: {
            playerId,
            partyMemberIds: [playerId],
            locale: options.language ?? this.config.language,
            matchmakingRegion: options.region ?? 'EU',
            platform: options.platform ?? 'Windows',
            numLocalPlayers: 1,
          },
        }, AuthSessionStoreKey.Fortnite);
      } catch (error) {
        if (error instanceof EpicgamesAPIError && error.code === 'errors.com.epicgames.failed_surface_token_validation') {
          if (this.discoveryAccess === access) this.discoveryAccess = undefined;
          if (retry) return request(false);
        }

        throw error;
      }
    };

    return request(true);
  }
}

export default Client;
