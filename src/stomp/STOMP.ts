import { AsyncQueue } from '@sapphire/async-queue';
import WS from 'ws';
import Base from '../Base';
import { AuthSessionStoreKey, RetryDecision } from '../../resources/enums';
import AuthenticationMissingError from '../exceptions/AuthenticationMissingError';
import RetryAbandonedError from '../exceptions/RetryAbandonedError';
import Endpoints from '../../resources/Endpoints';
import ReceivedFriendMessage from '../structures/friend/ReceivedFriendMessage';
import PartyMember from '../structures/party/PartyMember';
import ClientPartyMember from '../structures/party/ClientPartyMember';
import PartyMessage from '../structures/party/PartyMessage';
import ReceivedPartyInvitation from '../structures/party/ReceivedPartyInvitation';
import ReceivedPartyJoinRequest from '../structures/party/ReceivedPartyJoinRequest';
import STOMPConnectionTimeoutError from '../exceptions/STOMPConnectionTimeoutError';
import STOMPMessage from './STOMPMessage';
import STOMPConnectionError from '../exceptions/STOMPConnectionError';
import { decodeRawData, decodeSTOMPMessageBody } from '../util/Util';
import FriendPresence from '../structures/friend/FriendPresence';
import PresenceParty from '../structures/party/PresenceParty';
import STOMPMessageDedupe from './STOMPMessageDedupe';
import type Party from '../structures/party/Party';
import type ClientParty from '../structures/party/ClientParty';
import type { StompMessageData } from './STOMPMessage';
import type {
  EOSConnectMessage, EOSPartyInviteData, EOSPartyJoinRequestData, EOSPartyMemberUpdateData,
  EOSPresencePropsInGame, PresenceOnlineType, FortnitePartyPresenceData,
  FortnitePartyMemberData, EOSPartyUpdateData,
} from '../../resources/structs';

const JOIN_REQUEST_EXPIRATION_MS = 60 * 1000;

type EOSPartyScopedData = Pick<EOSPartyMemberUpdateData, 'party_id'>;

/**
 * Represents the client's EOS Connect STOMP manager (i.e. chat messages)
 */
class STOMP extends Base {
  private connection?: WS;
  public connectionId?: string;
  public publicConnectionId?: string;
  public privateConnectionId?: string;
  private publicSubscriptionId?: string;
  private privateSubscriptionId?: string;
  private pingInterval?: NodeJS.Timeout;
  private reconnectTimer?: NodeJS.Timeout;
  private reconnecting = false;
  private lifecycle = 0;
  private cancelConnect?: () => void;
  private cancelPartyRestore?: () => void;
  private cancelPartyTransition?: () => void;
  private partyEventQueue = new AsyncQueue();
  private handledMessages = new STOMPMessageDedupe(100);

  public get isConnected() {
    return this.connection?.readyState === WS.OPEN;
  }

  /**
   * Connects to EOS Connect and waits for initialization.
   */
  public async connect() {
    this.disconnect();
    const { lifecycle } = this;
    await this.openConnection();
    if (this.lifecycle !== lifecycle) throw new STOMPConnectionError('Connection cancelled');
  }

  private async openConnection() {
    const authSession = this.client.auth.sessions.get(AuthSessionStoreKey.FortniteEOS);
    if (!authSession) throw new AuthenticationMissingError(AuthSessionStoreKey.FortniteEOS);
    this.client.debug('[STOMP] Connecting...');
    const connectionStartTime = Date.now();
    const connection = new WS(`wss://${Endpoints.EOS_STOMP}`, {
      headers: {
        Authorization: `Bearer ${authSession.accessToken}`,
        'Epic-Connect-Device-Id': ' ',
        'Epic-Connect-Protocol': 'stomp',
      },
    });
    this.connection = connection;

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let connected = false;
      // Keep cancellation safe even if invoked before the timer is assigned.
      // eslint-disable-next-line prefer-const
      let connectionTimeout: NodeJS.Timeout;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectionTimeout);
        if (this.connection === connection) this.cancelConnect = undefined;
        if (error) {
          if (this.connection === connection) this.clearConnection();
          reject(error);
        } else {
          connected = true;
          resolve();
        }
      };
      const cancel = () => finish(new STOMPConnectionError('Connection cancelled'));
      this.cancelConnect = cancel;
      connectionTimeout = setTimeout(() => {
        finish(new STOMPConnectionTimeoutError(this.client.config.stompConnectionTimeout));
      }, this.client.config.stompConnectionTimeout);

      connection.once('close', (_code, reason) => {
        if (this.connection !== connection) return;
        if (!connected) {
          finish(new STOMPConnectionError(`Connection closed before initialization: ${reason}`));
          return;
        }
        const hadParty = !!this.client.party;
        this.clearConnection();
        this.reconnect(reason.toString(), hadParty);
      });

      connection.once('open', () => {
        if (this.connection !== connection) return;
        this.sendMessage({
          command: 'CONNECT',
          headers: {
            'accept-version': '1.0,1.1,1.2',
            'heart-beat': '30000,0',
            authorization: `Bearer ${authSession.accessToken}`,
          },
        });

        this.registerEvents(connection, () => finish(), (error) => finish(error), connectionStartTime);
      });

      connection.once('error', (error) => {
        this.client.debug(`[STOMP] Connection failed: ${error.message}`);
        finish(new STOMPConnectionError(error.message));
      });
    });
  }

  private reconnect(reason: string, hadParty: boolean) {
    if (this.reconnecting) return;
    this.reconnecting = true;
    const { lifecycle } = this;

    const retry = (attempt: number) => {
      if (this.lifecycle !== lifecycle) return;
      if (attempt >= this.client.config.stompMaxConnectionRetries) {
        this.reconnecting = false;
        this.client.debug(`[STOMP] Disconnected, retry limit reached: ${reason}`);
        this.client.logout().catch((error) => {
          this.client.debug(`[STOMP] Logout failed: ${error instanceof Error ? error.message : String(error)}`);
        });
        return;
      }

      const backoff = this.client.config.stompConnectionRetryBackoff;
      const wait = backoff[Math.min(attempt, backoff.length - 1)];
      this.reconnectTimer = setTimeout(async () => {
        this.reconnectTimer = undefined;
        const connecting = this.openConnection();
        const { connection } = this;
        try {
          await connecting;
          if (this.lifecycle !== lifecycle) return;
          if (connection && this.connection === connection) await this.restoreParty(connection, hadParty);
          if (this.lifecycle !== lifecycle) return;
          if (this.connection === connection && this.isConnected) {
            this.reconnecting = false;
            // Presence is scoped to the connection; republish under the new IDs after restoring the party.
            this.client.setStatus().catch((error) => {
              this.client.debug(`[STOMP] Presence refresh failed: ${error instanceof Error ? error.message : String(error)}`);
            });
            return;
          }
        } catch (error) {
          if (this.lifecycle !== lifecycle) return;
          this.client.debug(`[STOMP] Reconnect failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (this.connection === connection) this.clearConnection();
        retry(attempt + 1);
      }, wait);
    };

    retry(0);
  }

  private registerEvents(
    connection: WS,
    resolve: () => void,
    reject: (reason: Error) => void,
    connectionStartTime: number,
  ) {
    connection.on('message', async (raw: WS.RawData) => {
      if (this.connection !== connection) return;
      const text = decodeRawData(raw);
      const message = STOMPMessage.fromString(text);

      if (message.command === 'CONNECTED') {
        this.subscribeEAS(message.headers.session);
        return;
      }

      if (!message.body) {
        if (message.command === 'ERROR') reject(new STOMPConnectionError('STOMP initialization failed'));
        return;
      }
      if (message.command !== 'MESSAGE' && message.command !== 'ERROR') return;

      let data: unknown;
      try {
        data = JSON.parse(message.body);
      } catch {
        if (message.command === 'ERROR') reject(new STOMPConnectionError(message.body));
        else this.client.debug(`[STOMP] Invalid message body: ${message.body}`);
        return;
      }

      if (message.command === 'ERROR') {
        reject(new STOMPConnectionError(message.body));
        if (STOMP.isAuthenticationErrorFrame(data)) {
          this.client.debug('[STOMP] Authentication token is invalid; reconnecting...');
          connection.close();
        }

        return;
      }

      if (!STOMP.isEOSConnectMessage(data)) {
        this.client.debug(`[STOMP] Invalid message body: ${message.body}`);
        return;
      }

      if (data.type.startsWith('party.v2.') && this.client.config.disablePartyService) return;

      this.client.emit('stomp:message', data);
      if (this.connection !== connection) return;

      try {
        switch (data.type) {
          case 'core.connect.v1.connected':
            if (!data.connectionId || !this.publicSubscriptionId || !this.privateSubscriptionId) {
              reject(new STOMPConnectionError('EOS Connect did not provide Party v2 connection IDs'));
              return;
            }
            this.connectionId = data.connectionId;
            this.publicConnectionId = `${data.connectionId}#${this.publicSubscriptionId}`;
            this.privateConnectionId = `${data.connectionId}#${this.privateSubscriptionId}`;
            this.client.debug(`[STOMP] Successfully connected (${((Date.now() - connectionStartTime) / 1000).toFixed(2)}s)`);
            resolve();
            break;

          case 'core.connect.v1.connect-failed':
            reject(new STOMPConnectionError(data.message, data.statusCode));
            break;

          case 'social.chat.v1.NEW_WHISPER':
            await this.handleFriendMessage(data.payload.message, data.id!);
            break;

          case 'social.chat.v1.NEW_MESSAGE':
            await this.handleChatMessage(data);
            break;

          case 'social.chat.v1.MEMBERS_JOIN':
            await this.handleChatMembersJoin(data.payload, connection);
            break;

          case 'presence.v1.UPDATE':
            await this.handlePresence(data);
            break;

          case 'party.v2.MEMBER_JOINED':
            await this.handlePartyMemberJoined(data.payload);
            break;

          case 'party.v2.MEMBER_LEFT':
            await this.handlePartyMemberRemoved(data.payload);
            break;

          case 'party.v2.MEMBER_STATE_UPDATED':
          case 'party.v2.MEMBER_CONNECTED':
            await this.handlePartyMemberUpdated(data.payload);
            break;

            // A disconnect can recover; keep the roster until EOS expires the member.
          case 'party.v2.MEMBER_DISCONNECTED':
            await this.handlePartyMemberUpdated(data.payload, true);
            break;

          case 'party.v2.MEMBER_EXPIRED_AFTER_DISCONNECT':
            await this.handlePartyMemberRemoved(data.payload, 'party:member:expired');
            break;

            // Not needed, already handled by member leave and kick events
          case 'party.v2.MEMBER_EXPIRED_PARTY_DISBANDED':
            break;

            // Ignore, not needed
          case 'party.v2.MEMBER_REFRESH_SUMMARY':
            break;

          case 'party.v2.PARTY_UPDATED':
            await this.handlePartyUpdated(data.payload);
            break;

          case 'party.v2.MEMBER_KICKED':
            await this.handlePartyMemberRemoved(data.payload, 'party:member:kicked');
            break;

          case 'party.v2.INVITE_CREATED':
            await this.handlePartyInvite(data.payload);
            break;

            // Ignore for now
          case 'party.v2.INVITE_EXPIRED':
            break;

          case 'party.v2.JOIN_REQUEST_CREATED':
            await this.handlePartyJoinRequest(data.payload);
            break;

          default:
            this.client.debug(`[STOMP] Unknown message type: ${data.type}`);
            break;
        }
      } catch (error) {
        if (data.type.startsWith('party.v2.') && this.connection !== connection) return;
        const errorString = error instanceof Error ? `${error.name} - ${error.message}` : String(error);

        this.client.debug(`[STOMP] Error while processing ${data.type}: ${errorString}`);
        this.client.emit('stomp:message:error', error instanceof Error ? error : new Error(errorString));
      }
    });
  }

  private subscribeEAS(sessionId?: string) {
    const suffix = Math.floor(Math.random() * 0xffffffff).toString(16);

    this.publicSubscriptionId = `sub-eas-${suffix}`;
    this.privateSubscriptionId = `sub-eas-private-${suffix}`;

    const token = this.client.auth.sessions.get(AuthSessionStoreKey.FortniteEOS)!.accessToken;
    const destination = `deploymentId/${this.client.config.eosDeploymentId}/epicAccountId/${this.client.user.self!.id}`;

    const baseHeaders = {
      authorization: `Bearer ${token}`,
      'ec-coord-accept-language': 'en',
    };

    this.sendMessage({
      command: 'SUBSCRIBE',
      headers: {
        id: this.publicSubscriptionId,
        destination,
        ...sessionId ? { receipt: `sub-0-${sessionId}` } : {},
        ...baseHeaders,
      },
    });

    this.sendMessage({
      command: 'SUBSCRIBE',
      headers: {
        id: this.privateSubscriptionId,
        destination,
        'ec-coord-temporary-subscription': 'parties-internal',
        ...sessionId ? { receipt: `sub-1-${sessionId}` } : {},
        ...baseHeaders,
      },
    });

    this.pingInterval = setInterval(() => {
      if (this.isConnected) this.connection!.send('\n');
    }, 30000);
  }

  private static isEOSConnectMessage(value: unknown): value is EOSConnectMessage {
    return typeof value === 'object' && value !== null && 'type' in value && typeof value.type === 'string';
  }

  private static isAuthenticationErrorFrame(value: unknown) {
    return typeof value === 'object' && value !== null && 'statusCode' in value && value.statusCode === 4019;
  }

  private async handleFriendMessage(message: { senderId: string; body: string; time: number }, id?: string) {
    if (message.senderId === this.client.user.self!.id) return;

    const ensuredId = id ?? `${message.senderId}:${message.time}`;
    if (this.handledMessages.hasHandled(ensuredId)) return;
    this.handledMessages.markHandled(ensuredId);

    const friend = await this.client.waitForFriend(message.senderId);
    if (!friend) return;

    this.client.emit('friend:message', new ReceivedFriendMessage(this.client, {
      content: decodeSTOMPMessageBody(message.body),
      author: friend,
      id: ensuredId,
      sentAt: new Date(message.time),
    }));
  }

  private async handleChatMembersJoin(
    payload: Extract<EOSConnectMessage, { type: 'social.chat.v1.MEMBERS_JOIN' }>['payload'],
    connection: WS,
  ) {
    if (this.client.config.disablePartyService || payload?.type !== 'epic_party'
      || payload.namespace !== '_' || typeof payload.isReportable !== 'boolean') return;

    // Chat membership can arrive while joinParty is still fetching the party.
    await this.client.partyLock.wait();
    const party = this.client.party;
    if (this.connection !== connection || !party || payload.conversationId !== `ep-${party.eosId}`) return;

    party.isReportable = payload.isReportable;
  }

  private async handleChatMessage(data: Extract<EOSConnectMessage, { type: 'social.chat.v1.NEW_MESSAGE' }>) {
    const { conversation, message } = data.payload;

    if (conversation.type === 'dm') {
      await this.handleFriendMessage(message, data.id);
      return;
    }

    if (conversation.type !== 'epic_party' || this.client.config.disablePartyService) return;

    const { connection } = this;
    await this.client.partyLock.wait();
    if (this.connection !== connection) return;

    const id = data.id ?? `${message.senderId}:${message.time}`;
    if (this.handledMessages.hasHandled(id)) return;
    this.handledMessages.markHandled(id);

    const eosPartyId = conversation.conversationId.replace(/^ep-/, '');
    if (!this.client.party || this.client.party.eosId !== eosPartyId
      || message.senderId === this.client.user.self!.id) return;

    const author = this.client.party.members.get(message.senderId);
    if (!author) return;

    this.client.emit('party:member:message', new PartyMessage(this.client, {
      content: decodeSTOMPMessageBody(message.body),
      author,
      sentAt: new Date(message.time),
      id,
      party: this.client.party,
    }));
  }

  private async handlePresence(data: Extract<EOSConnectMessage, { type: 'presence.v1.UPDATE' }>) {
    await this.client.cacheLock.wait();

    const friend = await this.client.waitForFriend(data.payload.accountId);
    if (!friend) return;

    if (data.payload.status === 'offline') {
      friend.lastAvailableTimestamp = undefined;
      friend.party = undefined;
      this.client.emit('friend:offline', friend);
      return;
    }

    const presence = data.payload.perNs
      .find((entry) => entry.productId === 'Fortnite' || entry.ns === this.client.config.eosDeploymentId);
    if (!presence) return;

    const before = friend.presence;
    const after = new FriendPresence(this.client, presence, friend, presence.status);

    friend.lastAvailableTimestamp = Date.now();
    friend.presence = after;

    const rawParty = presence.props['party.joininfodata.286331153'];
    if (typeof rawParty === 'string') {
      const partyData = FriendPresence.parsePropsValue<FortnitePartyPresenceData>(rawParty);
      friend.party = new PresenceParty(this.client, partyData);
    } else {
      friend.party = undefined;
    }

    this.client.emit('friend:presence', before, after);
  }

  private async restoreParty(connection: WS, hadParty: boolean) {
    if (!hadParty || this.connection !== connection) return;

    await new Promise<void>((resolve, reject) => {
      const cancel = () => reject(new STOMPConnectionError('Party restoration cancelled'));
      this.cancelPartyRestore = cancel;
      this.client.recoverParty(hadParty).then(() => {
        if (this.cancelPartyRestore === cancel) this.cancelPartyRestore = undefined;
        resolve();
      }, (error) => {
        if (this.cancelPartyRestore === cancel) this.cancelPartyRestore = undefined;
        reject(error);
      });
    });
  }

  private async runPartyTransition(transition: (connection: WS) => void | Promise<void>) {
    const { connection } = this;
    if (!connection || this.client.config.disablePartyService) return;

    await this.partyEventQueue.wait();
    try {
      if (this.connection !== connection) return;
      await this.client.partyLock.wait();
      if (this.connection !== connection || this.client.config.disablePartyService) return;

      this.client.partyLock.lock();
      try {
        // Disconnect releases this transition's lock and queue slot while pending HTTP work settles.
        const cancelled = new Promise<void>((resolve) => {
          this.cancelPartyTransition = resolve;
        });
        await Promise.race([transition(connection), cancelled]);
      } finally {
        this.cancelPartyTransition = undefined;
        this.client.partyLock.unlock();
      }
    } finally {
      this.partyEventQueue.shift();
    }
  }

  private getCurrentParty(payload: EOSPartyScopedData): ClientParty | undefined {
    const partyId = payload.party_id;

    if (!partyId || !this.client.party || this.client.party.eosId !== partyId) return undefined;

    return this.client.party;
  }

  private async handlePartyMemberJoined(payload: EOSPartyMemberUpdateData) {
    await this.runPartyTransition(async (connection) => {
      const party = this.getCurrentParty(payload);
      if (!party) return;

      const isCurrent = () => this.connection === connection && this.client.party === party;
      const data: FortnitePartyMemberData = {
        id: payload.account_id,
        account_id: payload.account_id,
        account_dn: payload.account_dn,
        joined_at: payload.joined_at,
        updated_at: payload.updated_at,
        revision: 0,
        meta: {},
      };

      const memberId = payload.account_id;

      if (memberId === this.client.user.self!.id) {
        if (!party.me) party.members.set(memberId, new ClientPartyMember(party, data));
      } else {
        party.members.set(memberId, new PartyMember(party, data));
      }

      const member = party.members.get(memberId)!;
      member.updateEOSData(payload);
      this.client.xmpp.metadataStore.flushMemberMetadata(party, member);
      if (!isCurrent()) return;

      if (memberId === this.client.user.self!.id) {
        await party.me.sendPatch(party.me.meta.schema);
        if (!isCurrent()) return;
      }

      if (!member.displayName) {
        await member.fetch();
        if (!isCurrent()) return;
      }

      await this.client.setStatus();
      if (!isCurrent()) return;
      this.client.emit('party:member:joined', member);

      if (isCurrent() && party.me?.isLeader) await party.refreshSquadAssignments();
    });
  }

  private async handlePartyMemberUpdated(payload: EOSPartyMemberUpdateData, disconnected = false) {
    await this.runPartyTransition(() => {
      if (!payload || typeof payload.account_id !== 'string') return;
      const party = this.getCurrentParty(payload);
      if (!party) return;

      party.members.get(payload.account_id)?.updateEOSData(payload, disconnected);
    });
  }

  private async handlePartyMemberRemoved(
    payload: EOSPartyMemberUpdateData,
    event: 'party:member:left' | 'party:member:expired' | 'party:member:kicked' = 'party:member:left',
  ) {
    await this.runPartyTransition(async (connection) => {
      if (!payload || typeof payload.account_id !== 'string') return;
      const party = this.getCurrentParty(payload);
      if (!party) return;
      this.client.xmpp.metadataStore.discardMemberMetadata(party.id, payload.account_id);

      const member = party.members.get(payload.account_id);
      if (!member) return;

      party.members.delete(member.id);

      await this.client.initParty(this.client.config.createParty, false);
      if (this.connection !== connection) return;

      const currentParty = this.client.party;
      if (!currentParty) {
        await this.client.setStatus();
        if (this.connection !== connection || event === 'party:member:kicked') return;
      }

      this.client.emit(event, member);

      if (this.connection !== connection || !currentParty || this.client.party !== currentParty) return;
      if (currentParty.id !== party.id || currentParty.eosId !== party.eosId) return;
      if (currentParty.me?.isLeader && payload.account_id !== this.client.user.self!.id) {
        await currentParty.refreshSquadAssignments();
      }
    });
  }

  private async handlePartyUpdated(payload: EOSPartyUpdateData) {
    await this.runPartyTransition(() => {
      const party = this.getCurrentParty(payload);
      if (!party) return;

      if (payload.revision <= party.eosRevision) return;

      const prevLeaderId = party.eosLeaderId;

      party.updateEOSData({
        ...payload,
        id: payload.party_id,
        config: {
          joinability: payload.party_privacy_type,
          max_size: payload.max_number_of_members,
        },
      });

      if (payload.party_lead !== prevLeaderId) {
        const member = party.members.get(payload.party_lead);
        if (!member) return;

        this.client.emit('party:member:promoted', member);
      }
    });
  }

  private async handlePartyInvite(payload: EOSPartyInviteData) {
    if (this.client.config.disablePartyService || this.client.listenerCount('party:invite') === 0
      || (payload.invitee_id && payload.invitee_id !== this.client.user.self!.id)) return;

    const sender = await this.client.waitForFriend(payload.inviter_id);
    if (!sender || this.client.config.disablePartyService) return;

    const invitation = new ReceivedPartyInvitation(this.client, sender, this.client.user.self!, payload);

    this.client.emit('party:invite', invitation);
  }

  private async handlePartyJoinRequest(payload: EOSPartyJoinRequestData) {
    if (this.client.config.disablePartyService) return;
    const requesterId = payload.requester_id
      ?? payload.sent_by
      ?? payload.inviter_id
      ?? payload.account_id;
    if (!requesterId || this.client.listenerCount('party:joinrequest') === 0) return;

    const sender = await this.client.waitForFriend(requesterId);
    if (!sender) return;

    const sentAt = payload.sent_at ?? payload.sent ?? new Date().toISOString();
    const expiresAt = payload.expires_at ?? new Date(Date.now() + JOIN_REQUEST_EXPIRATION_MS).toISOString();

    this.client.emit('party:joinrequest', new ReceivedPartyJoinRequest(this.client, sender, this.client.user.self!, {
      sent_at: sentAt,
      expires_at: expiresAt,
    }));
  }

  /**
   * Updates public EOS presence for the current connection.
   * @param activityValue The activity text
   * @param props The presence properties
   * @param onlineType The online status
   */
  public async patchPresence(
    activityValue: string,
    props: EOSPresencePropsInGame,
    onlineType: PresenceOnlineType = 'online',
  ) {
    const { party } = this.client;
    const { publicConnectionId } = this;
    if (!publicConnectionId) return;

    try {
      await this.client.http.epicgamesRequest({
        method: 'PATCH',
        url: [
          Endpoints.EOS_PRESENCE,
          this.client.config.eosDeploymentId,
          this.client.user.self!.id,
          'presence',
          encodeURIComponent(publicConnectionId),
        ].join('/'),
        headers: { 'Content-Type': 'application/json' },
        data: {
          status: onlineType, activity: { value: activityValue }, conn: { props: {} }, props,
        },
      }, AuthSessionStoreKey.FortniteEOS, () => (
        this.client.party === party && this.publicConnectionId === publicConnectionId
          ? RetryDecision.Retry
          : RetryDecision.Abandon
      ));
    } catch (error) {
      if (error instanceof RetryAbandonedError) return;
      throw error;
    }
  }

  /**
   * Updates private EOS presence with the party's join information.
   * @param onlineType The presence's online type (e.g. "online" or "away")
   * @param party The party to advertise, or undefined to clear party information
   */
  public async patchInternalPresence(onlineType: PresenceOnlineType, party?: Party | ClientParty) {
    const { privateConnectionId } = this;
    if (!privateConnectionId) return;

    try {
      await this.client.http.epicgamesRequest({
        method: 'PATCH',
        url: [
          Endpoints.EOS_PARTY.replace('/party', '/presence/internal/v1/_'),
          this.client.user.self!.id,
          'presence',
          encodeURIComponent(privateConnectionId),
        ].join('/'),
        headers: { 'Content-Type': 'application/json' },
        data: {
          status: onlineType,
          activity: {},
          conn: { props: {} },
          ...party ? {
            party: {
              type: party.eosConfig.joinability,
              id: party.eosId,
              clientJoinable: party.eosConfig.joinability === 'OPEN',
              memberCount: party.size,
              timestamp: new Date().toISOString(),
            },
          } : {},
        },
      }, AuthSessionStoreKey.FortniteEOS, () => (
        this.client.party === party && this.privateConnectionId === privateConnectionId
          ? RetryDecision.Retry
          : RetryDecision.Abandon
      ));
    } catch (error) {
      if (error instanceof RetryAbandonedError) return;
      throw error;
    }
  }

  public disconnect() {
    this.lifecycle += 1;
    this.reconnecting = false;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.clearConnection();
  }

  private clearConnection() {
    const { cancelConnect, cancelPartyRestore, cancelPartyTransition, connection } = this;
    this.cancelConnect = undefined;
    this.cancelPartyRestore = undefined;
    this.cancelPartyTransition = undefined;
    this.connection = undefined;
    cancelConnect?.();
    cancelPartyRestore?.();
    cancelPartyTransition?.();
    clearInterval(this.pingInterval);
    this.pingInterval = undefined;

    if (connection) {
      connection.removeAllListeners();
      connection.on('error', () => {});
      if (connection.readyState !== WS.CLOSED) connection.terminate();
    }

    this.connectionId = undefined;
    this.publicConnectionId = undefined;
    this.privateConnectionId = undefined;
    this.publicSubscriptionId = undefined;
    this.privateSubscriptionId = undefined;
  }

  private sendMessage(message: StompMessageData) {
    this.connection!.send(new STOMPMessage(message).toString());
  }
}

export default STOMP;
