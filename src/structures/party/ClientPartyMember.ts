import { AsyncQueue } from '@sapphire/async-queue';
import crypto from 'crypto';
import Endpoints from '../../../resources/Endpoints';
import ClientPartyMemberMeta from './ClientPartyMemberMeta';
import PartyMember from './PartyMember';
import { AuthSessionStoreKey, RetryDecision } from '../../../resources/enums';
import EpicgamesAPIError from '../../exceptions/EpicgamesAPIError';
import PartyMemberNotFoundError from '../../exceptions/PartyMemberNotFoundError';
import RetryAbandonedError from '../../exceptions/RetryAbandonedError';
import { chunk } from '../../util/Util';
import type {
  CosmeticEnlightment, Cosmetics, CosmeticVariant, EOSPartyMemberSchema, FortnitePartyMemberData, FortnitePartyMemberSchema,
} from '../../../resources/structs';
import type Party from './Party';

/**
 * Represents the client's party member
 */
class ClientPartyMember extends PartyMember {
  /**
   * The patch queue
   */
  private patchQueue: AsyncQueue;

  private readonly retryDecision = () => (
    this.client.party === this.party ? RetryDecision.Retry : RetryDecision.Abandon
  );

  /**
   * The member's meta
   */
  public meta: ClientPartyMemberMeta;

  /**
   * @param party The party this member belongs to
   * @param fnData The member data
   */
  constructor(party: Party, fnData: FortnitePartyMemberData) {
    super(party, fnData);

    this.meta = new ClientPartyMemberMeta(this, fnData.meta);
    this.patchQueue = new AsyncQueue();

    this.update({ id: this.id, displayName: this.client.user.self!.displayName, externalAuths: this.client.user.self!.externalAuths });

    if (this.client.lastPartyMemberMeta) this.meta.update(this.client.lastPartyMemberMeta, true);
  }

  /**
   * Sends a meta patch to Epicgames's servers
   * @param updated The updated schema
   * @throws {EpicgamesAPIError}
   */
  public async sendPatch(updated: FortnitePartyMemberSchema): Promise<void> {
    await this.patchQueue.wait();
    const entries = Object.entries(updated).filter(([key]) => !this.party.eosId || key.startsWith('Default:'));
    try {
      for (const entriesChunk of chunk(entries, 32)) {
        // Member revisions require each chunk to finish before the next one begins.

        await this.sendPatchChunk(Object.fromEntries(entriesChunk));
      }
      if (this.client.config.savePartyMemberMeta) this.client.lastPartyMemberMeta = this.meta.schema;
    } finally {
      this.patchQueue.shift();
    }
  }

  private async sendPatchChunk(update: Record<string, unknown>): Promise<void> {
    try {
      await this.client.http.epicgamesRequest({
        method: 'PATCH',
        url: `${Endpoints.BR_PARTY}/parties/${this.party.id}/members/${this.id}/meta`,
        headers: { 'Content-Type': 'application/json' },
        data: { delete: [], revision: this.revision, update },
      }, AuthSessionStoreKey.Fortnite, this.retryDecision);
      this.revision += 1;
    } catch (error) {
      if (!(error instanceof EpicgamesAPIError) || error.code !== 'errors.com.epicgames.social.party.stale_revision') throw error;
      this.revision = parseInt(error.messageVars[1], 10);
      await this.sendPatchChunk(update);
    }
  }

  /**
   * Updates the client's active EOS party connection
   * @param updated The updated schema
   * @throws {PartyMemberNotFoundError} The client is no longer a member of the party
   * @throws {RetryAbandonedError} The party or connection changed
   * @throws {EpicgamesAPIError}
   */
  public async sendEOSPatch(updated: EOSPartyMemberSchema): Promise<void> {
    await this.patchQueue.wait();
    try {
      await this.sendEOSPatchAttempt(updated);
    } finally {
      this.patchQueue.shift();
    }
  }

  private get eosConnection() {
    const { privateConnectionId, publicConnectionId } = this.client.stomp;

    return this.eosConnections?.find(({ id }) => id === privateConnectionId)
      ?? this.eosConnections?.find(({ id }) => id === publicConnectionId);
  }

  private async sendEOSPatchAttempt(updated: EOSPartyMemberSchema, retried = false): Promise<void> {
    const { privateConnectionId, publicConnectionId } = this.client.stomp;
    const retryDecision = () => {
      if (this.party.members.get(this.id) !== this) return RetryDecision.Abandon;
      if (this.client.stomp.privateConnectionId !== privateConnectionId || this.client.stomp.publicConnectionId !== publicConnectionId) {
        return RetryDecision.Abandon;
      }

      return this.retryDecision();
    };

    if (retryDecision() === RetryDecision.Abandon) throw new RetryAbandonedError();

    let connection = this.eosConnection;
    if (retried || this.eosRevision === undefined || !connection) {
      const current = await this.client.eosParty.getParty(this.party.eosId);
      if (retryDecision() === RetryDecision.Abandon) throw new RetryAbandonedError();

      const member = current.members?.find((m) => m.account_id === this.id);
      if (!member) throw new PartyMemberNotFoundError(this.id);

      this.updateEOSData(member);
      connection = this.eosConnection;
    }

    const revision = this.eosRevision;
    if (revision === undefined || !connection) throw new Error('The active EOS party member connection was not found');

    try {
      await this.client.eosParty.patchMember(this.party.eosId, {
        revision,
        connection: {
          local_play_enabled: connection.local_play_enabled,
          ...updated,
          id: connection.id,
          deployment_id: connection.deployment_id,
        },
      }, retryDecision);
    } catch (error) {
      if (!(error instanceof EpicgamesAPIError)
        || error.code !== 'errors.com.epicgames.social.party.stale_revision') throw error;
      if (retryDecision() === RetryDecision.Abandon) throw new RetryAbandonedError();
      if (retried) throw error;

      await this.sendEOSPatchAttempt(updated, true);
      return;
    }

    if (retryDecision() === RetryDecision.Abandon) return;

    // STOMP can deliver the new revision before the patch completes.
    if (this.eosRevision === revision) this.eosRevision += 1;
    if (this.eosRevision === revision + 1 && this.eosConnection === connection) {
      Object.assign(connection, updated);
    }
  }

  /**
   * Updates the client party member's readiness
   * @param ready Whether the client party member is ready
   * @throws {EpicgamesAPIError}
   */
  public async setReadiness(ready: boolean) {
    let data = this.meta.get('Default:MatchmakingInfo_j');
    data = this.meta.set('Default:MatchmakingInfo_j', {
      ...data,
      MatchmakingInfo: {
        ...data.MatchmakingInfo,
        readyStatus: ready ? 'Ready' : 'NotReady',
        readyInputType: ready ? 'Touch' : 'Count',
        readyStatusMMId: ready ? crypto.randomUUID().replaceAll('-', '').toUpperCase() : '',
      },
    });
    await this.sendPatch({ 'Default:MatchmakingInfo_j': data });
  }

  /**
   * Updates the client party member's sitting out state
   * @param sittingOut Whether the client party member is sitting out
   * @throws {EpicgamesAPIError}
   */
  public async setSittingOut(sittingOut: boolean) {
    let data = this.meta.get('Default:MatchmakingInfo_j');
    data = this.meta.set('Default:MatchmakingInfo_j', {
      ...data,
      MatchmakingInfo: {
        ...data.MatchmakingInfo,
        readyStatus: sittingOut ? 'SittingOut' : 'NotReady',
        readyInputType: 'Count',
        readyStatusMMId: '',
      },
    });
    await this.sendPatch({ 'Default:MatchmakingInfo_j': data });
  }

  /**
   * Updates the client party member's level
   * @param level The new level
   * @throws {EpicgamesAPIError}
   */
  public async setLevel(level: number) {
    return this.setBattlePass(this.meta.battlepass?.bHasPurchasedPass ?? false, level);
  }

  /**
   * Updates the client party member's battle pass info
   * @param isPurchased Whether the battle pass is purchased
   * @param level The battle pass level
   * @throws {EpicgamesAPIError}
   */
  public async setBattlePass(isPurchased: boolean, level: number) {
    let data = this.meta.get('Default:BattlePassInfo_j');
    data = this.meta.set('Default:BattlePassInfo_j', {
      ...data,
      BattlePassInfo: {
        ...data.BattlePassInfo,
        bHasPurchasedPass: isPurchased,
        passLevel: level,
      },
    });

    await this.sendPatch({
      'Default:BattlePassInfo_j': data,
    });
  }

  /**
   * Updates the client party member's banner
   * @param bannerId The new banner's id
   * @param color The new banner's color
   * @throws {EpicgamesAPIError}
   */
  public async setBanner(bannerId: string, color: string) {
    let data = this.meta.get('Default:MpLoadout1_j');
    data = this.meta.set('Default:MpLoadout1_j', {
      ...data,
      MpLoadout1: {
        ...data.MpLoadout1,
        s: {
          ...data.MpLoadout1?.s,
          li: {
            ...(data.MpLoadout1?.s?.li || {}),
            i: bannerId,
          },
          lc: {
            ...(data.MpLoadout1?.s?.lc || {}),
            i: color,
          },
        },
      },
    });

    await this.sendPatch({
      'Default:MpLoadout1_j': data,
    });
  }

  /**
   * Updates multiple cosmetics for the client party member.
   * If a cosmetic is set to `undefined` or any falsy value, it will be cleared, if possible.
   * If a cosmetic is not provided, it will remain unchanged.
   * @param cosmetics An object specifying the cosmetics to update, including outfit, backpack, pickaxe and shoes.
   * @throws {EpicgamesAPIError}
   */
  public async setCosmetics(cosmetics: Cosmetics = {}) {
    const {
      outfit, backpack, pickaxe, shoes,
    } = cosmetics;
    let data = this.meta.get('Default:MpLoadout1_j');
    let loadoutMetaData = this.meta.get('Default:LoadoutMeta_j');

    const buildVariantArray = (variants?: CosmeticVariant[]) => {
      const highestChannelIndex = (variants ?? []).reduce((highest, variant) => (
        Number.isInteger(variant.channelIndex) && variant.channelIndex > highest
          ? variant.channelIndex
          : highest
      ), -1);

      return new Array(highestChannelIndex + 1).fill(0);
    };

    const nextSlots = {
      ...(data.MpLoadout1?.s || {}),
    } as Record<string, { i: string; v?: Array<string | number> }>;

    if (outfit) {
      const variants = buildVariantArray(outfit.variants);
      outfit.variants?.forEach((v) => {
        variants[v.channelIndex] = v.variantIndex;
      });

      nextSlots.ac = {
        i: outfit.id,
        v: variants,
      };

      loadoutMetaData = this.meta.set('Default:LoadoutMeta_j', {
        ...loadoutMetaData,
        LoadoutMeta: {
          ...loadoutMetaData.LoadoutMeta,
          scratchpad: outfit.enlightment?.length === 2 ? [{
            t: outfit.enlightment[0],
            v: outfit.enlightment[1],
          }] : [],
        },
      });
    }

    if (Object.hasOwn(cosmetics, 'backpack')) {
      if (!backpack) {
        delete nextSlots.ab;
      } else {
        const variants = buildVariantArray(backpack.variants);
        backpack.variants?.forEach((v) => {
          variants[v.channelIndex] = v.variantIndex;
        });

        nextSlots.ab = {
          i: backpack.id,
          v: variants,
        };
      }
    }

    if (pickaxe) {
      const variants = buildVariantArray(pickaxe.variants);
      pickaxe.variants?.forEach((v) => {
        variants[v.channelIndex] = v.variantIndex;
      });

      nextSlots.ap = {
        i: pickaxe.id,
        v: variants,
      };
    }

    if (Object.hasOwn(cosmetics, 'shoes')) {
      if (!shoes) {
        delete nextSlots.as;
      } else {
        nextSlots.as = {
          i: shoes.id,
          v: [],
        };
      }
    }

    data = this.meta.set('Default:MpLoadout1_j', {
      ...data,
      MpLoadout1: {
        ...data.MpLoadout1,
        s: nextSlots,
      },
    });

    const patch: FortnitePartyMemberSchema = {
      'Default:MpLoadout1_j': data,
    };

    if (outfit) patch['Default:LoadoutMeta_j'] = loadoutMetaData;

    await this.sendPatch(patch);
  }

  /**
   * Updates the client party member's outfit
   * @param id The outfit's ID
   * @param variants The outfit's variants
   * @param enlightment The outfit's enlightment
   * @throws {EpicgamesAPIError}
   */
  public async setOutfit(id: string, variants: CosmeticVariant[] = [], enlightment?: CosmeticEnlightment) {
    return this.setCosmetics({ outfit: { id, variants, enlightment } });
  }

  /**
   * Updates the client party member's backpack
   * @param id The backpack's ID
   * @param variants The backpack's variants
   * @param path The backpack's path in the game files
   * @throws {EpicgamesAPIError}
   */
  public async setBackpack(id: string, variants: CosmeticVariant[] = [], path?: string) {
    return this.setCosmetics({ backpack: { id, variants, path } });
  }

  /**
   * Updates the client party member's pet
   * @param id The pet's ID
   * @param variants The pet's variants
   * @param path The pet's path in the game files
   */
  public async setPet(id: string, variants: CosmeticVariant[] = [], path?: string) {
    return this.setCosmetics({ backpack: { id, variants, path: path ?? '/BRCosmetics/Athena/Items/Cosmetics/PetCarriers' } });
  }

  /**
   * Updates the client party member's pickaxe
   * @param id The pickaxe's ID
   * @param variants The pickaxe's variants
   * @param path The pickaxe's path in the game files
   * @throws {EpicgamesAPIError}
   */
  public async setPickaxe(id: string, variants: CosmeticVariant[] = [], path?: string) {
    return this.setCosmetics({ pickaxe: { id, variants, path } });
  }

  /**
   * Updates the client party member's shoes
   * @param id The shoes's ID
   * @param path The shoes' path in the game files
   * @throws {EpicgamesAPIError}
   */
  public async setShoes(id: string, path?: string) {
    return this.setCosmetics({ shoes: { id, path } });
  }

  /**
   * Updates the client party member's emote
   * @param id The emote's ID
   * @param path The emote's path in the game files
   * @throws {EpicgamesAPIError}
   */
  public async setEmote(id: string, path?: string) {
    if (this.meta.get('Default:FrontendEmote_j').FrontendEmote.pickable !== 'None') await this.clearEmote();

    let data = this.meta.get('Default:FrontendEmote_j');
    data = this.meta.set('Default:FrontendEmote_j', {
      ...data,
      FrontendEmote: {
        ...data.FrontendEmote,
        pickable: `${path?.replace(/\/$/, '') ?? '/BRCosmetics/Athena/Items/Cosmetics/Dances'}/${id}.${id}`,
        emoteSection: -2,
      },
    });

    await this.sendPatch({
      'Default:FrontendEmote_j': data,
    });
  }

  /**
   * Updates the client party member's emoji
   * @param id The emoji's ID
   * @param path The emoji's path in the game files
   * @throws {EpicgamesAPIError}
   */
  public async setEmoji(id: string, path?: string) {
    return this.setEmote(id, path ?? '/BRCosmetics/Athena/Items/Cosmetics/Dances/Emoji');
  }

  /**
   * Clears the client party member's emote and emoji
   * @throws {EpicgamesAPIError}
   */
  public async clearEmote() {
    let data = this.meta.get('Default:FrontendEmote_j');

    data = this.meta.set('Default:FrontendEmote_j', {
      ...data,
      FrontendEmote: {
        ...data.FrontendEmote,
        pickable: 'None',
        emoteSection: -1,
      },
    });

    await this.sendPatch({
      'Default:FrontendEmote_j': data,
    });
  }

  /**
   * Clears the client party member's backpack
   * @throws {EpicgamesAPIError}
   */
  public async clearBackpack() {
    await this.setCosmetics({ backpack: undefined });
  }

  /**
   * Clears the client party member's shoes
   * @throws {EpicgamesAPIError}
   */
  public async clearShoes() {
    await this.setCosmetics({ shoes: undefined });
  }

  /**
   * Updates the client party member's match state.
   * NOTE: This is visually, the client will not actually join a match
   * @param isPlaying Whether the client is in a match
   * @param playerCount The match player count (must be between 0 and 255)
   * @param startedAt The start date of the match
   * @throws {EpicgamesAPIError}
   */
  public async setPlaying(isPlaying = true, playerCount = 100, startedAt = new Date()) {
    await this.sendPatch({
      'Default:PackedState_j': this.meta.set('Default:PackedState_j', {
        ...this.meta.get('Default:PackedState_j'),
        PackedState: {
          ...this.meta.get('Default:PackedState_j').PackedState,
          location: isPlaying ? 'InGame' : 'PreLobby',
          gameMode: isPlaying ? 'InBattleRoyale' : 'None',
        },
      }),
      'Default:NumAthenaPlayersLeft_U': this.meta.set('Default:NumAthenaPlayersLeft_U', playerCount),
      'Default:UtcTimeStartedMatchAthena_s': this.meta.set('Default:UtcTimeStartedMatchAthena_s', startedAt.toISOString()),
    });
  }

  /**
   * Updates the client party member's pre lobby map marker.
   * [0, 0] would be the center of the map
   * @param isSet Whether the marker is set
   * @param locationX The marker x location
   * @param locationY The marker y location
   * @throws {EpicgamesAPIError}
   */
  public async setMarker(isSet: boolean, locationX?: number, locationY?: number) {
    let data = this.meta.get('Default:FrontEndMapMarker_j');

    data = this.meta.set('Default:FrontEndMapMarker_j', {
      ...data,
      FrontEndMapMarker: {
        ...data.FrontEndMapMarker,
        bIsSet: isSet,
        markerLocation: {
          ...data.FrontEndMapMarker.markerLocation,
          x: locationY || 0,
          y: locationX || 0,
        },
      },
    });

    await this.sendPatch({
      'Default:FrontEndMapMarker_j': data,
    });
  }

  /**
   * Updates the client party member's cosmetic stats.
   * Crowns are shown when using the EID_Coronet emote
   * @param crowns The amount of crowns / "Royal Royales"
   * @param rankedProgression The ranked progression
   * @throws {EpicgamesAPIError}
   */
  public async setCosmeticStats(crowns: number, rankedProgression: number) {
    let data = this.meta.get('Default:LoadoutMeta_j');
    const currentStats: { statName: string; statValue: number }[] = data.LoadoutMeta?.stats || [];

    const setStat = (name: string, value: number) => {
      const idx = currentStats.findIndex((s) => s.statName === name);
      if (idx > -1) currentStats[idx].statValue = value;
      else currentStats.push({ statName: name, statValue: value });
    };

    setStat('HabaneroProgression', rankedProgression);
    setStat('TotalRoyalRoyales', crowns);
    setStat('TotalVictoryCrowns', crowns);
    setStat('HasCrown', crowns > 0 ? 1 : 0);

    data = this.meta.set('Default:LoadoutMeta_j', {
      ...data,
      LoadoutMeta: {
        ...data.LoadoutMeta,
        stats: currentStats,
      },
    });

    await this.sendPatch({
      'Default:LoadoutMeta_j': data,
    });
  }
}

export default ClientPartyMember;
