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
    if (this.refreshPromise) return this.refreshPromise;

    const { lifecycle } = this.client.auth;
    this.refreshLock.lock();
    clearTimeout(this.refreshTimeout);
    this.refreshTimeout = undefined;

    // Publish the shared promise before http:request listeners can reenter refresh().
    this.refreshPromise = Promise.resolve().then(() => this.runRefresh(lifecycle));
    return this.refreshPromise;
  }

  private async runRefresh(lifecycle: number) {
    try {
      // Release waiting requests before invalid-token recovery can restart the client.
      try {
        this.ensureRefreshActive(lifecycle);
        await this.renew(lifecycle);
      } finally {
        this.refreshLock.unlock();
      }
    } catch (error) {
      if (this.type !== AuthSessionType.FortniteClientCredentials) {
        await this.client.auth.handleRefreshFailure(this, error);
      }
      throw error;
    } finally {
      this.refreshPromise = undefined;
    }
  }

  protected ensureRefreshActive(lifecycle: number) {
    const { auth } = this.client;
    if (lifecycle !== auth.lifecycle || !auth.sessions.some((session: AuthSession<AuthSessionType>) => session === this)) {
      throw new Error('Authentication refresh cancelled');
    }
  }

  protected abstract renew(lifecycle: number): Promise<void>;
}

export default AuthSession;
