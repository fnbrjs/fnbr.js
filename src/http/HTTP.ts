import axios from 'axios';
import { randomUUID } from 'crypto';
import Base from '../Base';
import AuthenticationMissingError from '../exceptions/AuthenticationMissingError';
import { invalidTokenCodes } from '../../resources/constants';
import EpicgamesAPIError from '../exceptions/EpicgamesAPIError';
import RetryAbandonedError from '../exceptions/RetryAbandonedError';
import { RetryDecision } from '../../resources/enums';
import type { AuthSessionStoreKey } from '../../resources/enums';
import type { EpicgamesAPIErrorData } from '../../resources/httpResponses';
import type Client from '../Client';
import type { AxiosInstance, HeadersDefaults, AxiosRequestConfig } from 'axios';

interface RequestHeaders {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Preserve accepted request header values.
  [key: string]: any;
}

type RequestConfig = Omit<AxiosRequestConfig, 'headers'> & {
  headers?: RequestHeaders;
};

export type RetryDecisionCallback = () => RetryDecision;

/**
 * Represents the client's HTTP manager
 * @private
 */
class HTTP extends Base {
  /**
   * The axios instance
   */
  private axios: AxiosInstance;

  /**
   * @param client The main client
   */
  constructor(client: Client) {
    super(client);

    this.axios = axios.create({
      ...this.client.config.http,
      headers: {
        'Content-Type': null,
        ...this.client.config.http.headers,
      },
    });

    // Clear all default content type headers
    (Object.keys(this.axios.defaults.headers) as (keyof HeadersDefaults)[]).forEach((h) => {
      delete this.axios.defaults.headers[h]?.['Content-Type'];
    });
  }

  /**
   * Sends an HTTP request
   * @param config The request config
   * @param retryDecision The callback deciding how to handle a rate limit retry
   * @param retries How many times this request has been retried (5xx errors)
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Preserve the default response type.
  public async request<T = any>(
    config: RequestConfig,
    retryDecision?: RetryDecisionCallback,
    retries = 0,
  ): Promise<T> {
    const reqStartTime = Date.now();
    const reqId = randomUUID();

    const httpConfig = {
      ...config,
      headers: {
        'Accept-Language': this.client.config.language,
        ...config.headers,
      },
    };

    this.client.emit('http:request', reqId, httpConfig);

    try {
      const response = await this.axios.request<T>(httpConfig);

      const reqDurationMs = Date.now() - reqStartTime;

      const reqDurationHumanReadable = (reqDurationMs / 1000).toFixed(2);
      this.client.debug(`${config.method?.toUpperCase() ?? 'GET'} ${config.url} (${reqDurationHumanReadable}s): `
        + `${response.status} ${response.statusText}`, 'http');

      this.client.emit('http:response', reqId, httpConfig, response, reqDurationMs);

      return response.data;
    } catch (err: unknown) {
      const reqDuration = ((Date.now() - reqStartTime) / 1000);
      if (axios.isAxiosError<EpicgamesAPIErrorData>(err)) {
        const errResponse = err.response;
        const errResponseData = errResponse?.data;

        const reqDurationMs = Date.now() - reqStartTime;

        const reqDurationHumanReadable = (reqDurationMs / 1000).toFixed(2);
        const statusText = errResponse ? `${errResponse.status} ${errResponse.statusText}` : err.code ?? err.message;

        this.client.debug(`${config.method?.toUpperCase() ?? 'GET'} ${config.url} (${reqDurationHumanReadable}s): `
          + `${statusText}`, 'http');

        if (errResponse) this.client.emit('http:response', reqId, httpConfig, errResponse, reqDurationMs);
        else this.client.emit('http:error', reqId, httpConfig, err, reqDurationMs);

        if (errResponse?.status.toString().startsWith('5') && retries < this.client.config.restRetryLimit) {
          return this.request(config, retryDecision, retries + 1);
        }

        if (
          this.client.config.handleRatelimits && errResponse
          && (errResponse.status === 429 || errResponseData?.errorCode === 'errors.com.epicgames.common.throttled')
        ) {
          const retryString = errResponse.headers['retry-after']
            || errResponseData?.messageVars?.[0]
            || errResponseData?.errorMessage?.match(/(?<=in )\d+(?= second)/)?.[0];
          const retryAfter = parseInt(retryString, 10);
          if (!Number.isNaN(retryAfter)) {
            let decision = retryDecision?.() ?? RetryDecision.Retry;
            if (decision === RetryDecision.Abandon) throw new RetryAbandonedError();
            if (decision === RetryDecision.Throw) throw err;

            await new Promise<void>((resolve) => {
              setTimeout(resolve, (retryAfter * 1000) + 100);
            });

            decision = retryDecision?.() ?? RetryDecision.Retry;
            if (decision === RetryDecision.Abandon) throw new RetryAbandonedError();
            if (decision === RetryDecision.Throw) throw err;

            return this.request(config, retryDecision, retries);
          }
        }
      } else {
        const error = err instanceof Error ? err : new Error(String(err));
        this.client.debug(`${config.method?.toUpperCase() ?? 'GET'} ${config.url} `
          + `(${reqDuration.toFixed(2)}s): ${error.name} - ${error.message}`, 'http');
      }

      throw err;
    }
  }

  /**
   * Sends an HTTP request to the Fortnite API
   * @param config The request config
   * @param auth The auth session to use
   * @param retryDecision The callback deciding how to handle a rate limit retry
   * @param authRetries How many times authentication has been retried (at most once)
   * @throws {AuthenticationMissingError} The requested session is missing or was replaced while waiting for refresh
   * @throws {EpicgamesAPIError}
   * @throws {AxiosError}
   * @throws {RetryAbandonedError}
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Preserve the default response type.
  public async epicgamesRequest<T = any>(
    config: RequestConfig,
    auth?: AuthSessionStoreKey,
    retryDecision?: RetryDecisionCallback,
    authRetries = 0,
  ): Promise<T> {
    const { lifecycle } = this.client.auth;
    const authSession = auth ? this.client.auth.sessions.get(auth) : undefined;
    const isCurrentSession = () => auth && lifecycle === this.client.auth.lifecycle && this.client.auth.sessions.get(auth) === authSession;

    if (auth) {
      if (!authSession) throw new AuthenticationMissingError(auth);
      await authSession.refreshLock.wait();
      if (!isCurrentSession()) throw new AuthenticationMissingError(auth);
    }

    const accessToken = authSession?.accessToken;
    try {
      return await this.request<T>({
        ...config,
        ...authSession && {
          headers: {
            ...config.headers,
            Authorization: `bearer ${accessToken}`,
          },
        },
      }, retryDecision);
    } catch (err: unknown) {
      if (axios.isAxiosError<EpicgamesAPIErrorData>(err)) {
        const errorData = err.response?.data;
        if (authRetries === 0 && auth && authSession && errorData && invalidTokenCodes.includes(errorData.errorCode)
          && isCurrentSession()) {
          // A different request may have already refreshed the rejected token.
          if (authSession.accessToken === accessToken) await authSession.refresh();

          if (isCurrentSession()) {
            return this.epicgamesRequest<T>(config, auth, retryDecision, authRetries + 1);
          }
        }

        if (errorData && typeof errorData.errorCode === 'string' && err.response) {
          throw new EpicgamesAPIError(errorData, config, err.response.status);
        }
      }

      throw err;
    }
  }
}

export default HTTP;
