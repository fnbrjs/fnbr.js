import Base from '../Base';
import AsyncLock from '../util/AsyncLock';
import { AuthSessionType } from '../../resources/enums';
import type Client from '../Client';
import type { AuthData } from '../../resources/structs';

/**
 * Represents an auth session
 */
abstract class AuthSession<T extends AuthSessionType> extends Base {
  /**
   * The access token
   */
  public accessToken: string;

  /**
   * The time when the access token expires
   */
  public expiresAt: Date;

  /**
   * The account id
   */
  public accountId: string;

  /**
   * The client id
   */
  public clientId: string;

  /**
   * The auth session type
   */
  public type: T;

  /**
   * The client secret
   */
  public clientSecret: string;

  /**
   * The refresh lock
   */
  public refreshLock: AsyncLock;

  /**
   * The timer for the next scheduled refresh
   */
  public refreshTimeout?: NodeJS.Timeout;

  /** The refresh shared by callers of this session. */
  private refreshPromise?: Promise<void>;

  constructor(client: Client, data: AuthData, clientSecret: string, type: T) {
    super(client);

    this.accessToken = data.access_token;
    this.expiresAt = new Date(data.expires_at);
    this.accountId = data.account_id;
    this.clientId = data.client_id;

    this.type = type;
    this.clientSecret = clientSecret;

    this.refreshLock = new AsyncLock();
  }

  public get isExpired() {
    return this.expiresAt.getTime() < Date.now();
  }

  /**
   * Shares the current refresh with concurrent callers, including scheduled refreshes.
   */
  public refresh(): Promise<void> {
    if (!this.refreshPromise) {
      this.refreshPromise = this.runRefresh().finally(() => {
        this.refreshPromise = undefined;
      });
    }

    return this.refreshPromise;
  }

  private async runRefresh() {
    const { lifecycle } = this.client.auth;
    this.refreshLock.lock();
    clearTimeout(this.refreshTimeout);
    this.refreshTimeout = undefined;

    try {
      // Store the shared promise before a synchronous http:request listener can call refresh again.
      await Promise.resolve();
      if (lifecycle !== this.client.auth.lifecycle) throw new Error('Authentication refresh cancelled');

      await this.renew();
    } catch (error) {
      this.refreshLock.unlock();
      if (this.type !== AuthSessionType.FortniteClientCredentials) {
        await this.client.auth.handleRefreshFailure(this, error);
      }
      throw error;
    }

    this.refreshLock.unlock();
  }

  protected abstract renew(): Promise<void>;
}

export default AuthSession;
