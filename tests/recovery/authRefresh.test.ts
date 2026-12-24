import { expect, jest, test } from '@jest/globals';
import { AuthSessionStoreKey } from '../../resources/enums';
import FortniteClientCredentialsAuthSession from '../../src/auth/FortniteClientCredentialsAuthSession';
import LauncherAuthSession from '../../src/auth/LauncherAuthSession';
import AuthenticationMissingError from '../../src/exceptions/AuthenticationMissingError';
import EpicgamesAPIError from '../../src/exceptions/EpicgamesAPIError';
import AsyncLock from '../../src/util/AsyncLock';
import { makeHarness, selfId, setupRecoveryFixtures } from './fixtures';

setupRecoveryFixtures();

const invalidToken = {
  isAxiosError: true,
  response: { status: 401, data: { errorCode: 'errors.com.epicgames.common.oauth.invalid_token' } },
};

function refreshData() {
  return {
    access_token: 'renewed', account_id: selfId, client_id: 'fixture-client', expires_at: new Date(Date.now() + 3600000).toISOString(),
    expires_in: 3600, token_type: 'bearer', refresh_token: 'renewed-refresh', refresh_expires: 7200,
    refresh_expires_at: new Date(Date.now() + 7200000).toISOString(), internal_client: true, client_service: 'fortnite',
  };
}

test('overlapping locks keep early and late waiters pending until the last release', async () => {
  const lock = new AsyncLock();
  const resumed = jest.fn();
  lock.lock();
  const early = lock.wait().then(resumed);
  lock.lock();
  const late = lock.wait().then(resumed);
  lock.unlock();
  await Promise.resolve();
  expect(resumed).not.toHaveBeenCalled();

  lock.unlock();
  await Promise.all([early, late]);
  expect(resumed).toHaveBeenCalledTimes(2);
  expect(lock.isLocked).toBe(false);
});

test.each(Object.values(AuthSessionStoreKey))('%s shares concurrent and reentrant refreshes', async (key) => {
  const { client } = makeHarness();
  const data = refreshData();
  client.auth.sessions.set(AuthSessionStoreKey.Launcher, new LauncherAuthSession(client, {
    ...data, app: 'launcher', scope: [], displayName: 'Fixture User', in_app_id: selfId,
  }, 'fixture-secret'));
  client.auth.sessions.set(AuthSessionStoreKey.FortniteClientCredentials, new FortniteClientCredentialsAuthSession(client, {
    ...data, product_id: 'fixture-product', application_id: 'fixture-application',
  }, 'fixture-secret'));
  const session = client.auth.sessions.get(key)!;
  const created = jest.fn();
  client.on('refreshtoken:created', created);
  let nested: Promise<void> | undefined;
  const request = jest.spyOn(client.http, 'request').mockImplementationOnce(async () => {
    nested = session.refresh();
    return data;
  });

  await Promise.all([session.refresh(), session.refresh()]);
  await nested;
  expect(request).toHaveBeenCalledTimes(1);
  expect(session.accessToken).toBe(data.access_token);
  expect(session.refreshLock.isLocked).toBe(false);
  if (key === AuthSessionStoreKey.Launcher) expect(created).toHaveBeenCalledWith(expect.objectContaining({ expiresIn: 7200 }));
});

test('failed refreshes reject all callers and permit another attempt', async () => {
  const { client } = makeHarness();
  const session = client.auth.sessions.get(AuthSessionStoreKey.Fortnite)!;
  const error = new Error('Refresh failed');
  const request = jest.spyOn(client.http, 'request').mockRejectedValueOnce(error).mockResolvedValueOnce(refreshData());
  await Promise.all([expect(session.refresh()).rejects.toBe(error), expect(session.refresh()).rejects.toBe(error)]);
  expect(session.refreshLock.isLocked).toBe(false);
  await session.refresh();
  expect(request).toHaveBeenCalledTimes(2);
});

test('a session removed during the refresh wait prevents sending the request', async () => {
  const { client } = makeHarness();
  const key = AuthSessionStoreKey.Fortnite;
  const session = client.auth.sessions.get(key)!;
  session.refreshLock.lock();
  const request = jest.spyOn(client.http, 'request');
  const pending = client.http.epicgamesRequest({}, key);
  client.auth.sessions.delete(key);
  session.refreshLock.unlock();

  await expect(pending).rejects.toBeInstanceOf(AuthenticationMissingError);
  expect(request).not.toHaveBeenCalled();
});

test('a late invalid-token response cannot refresh a replaced session or retry with its replacement', async () => {
  const { client } = makeHarness();
  const key = AuthSessionStoreKey.Fortnite;
  const original = client.auth.sessions.get(key)!;
  const replacement = makeHarness().client.auth.sessions.get(key)!;
  const request = jest.spyOn(client.http, 'request').mockImplementationOnce(async () => {
    client.auth.sessions.set(key, replacement);
    throw invalidToken;
  });

  await expect(client.http.epicgamesRequest({}, key)).rejects.toBeInstanceOf(EpicgamesAPIError);
  expect(request).toHaveBeenCalledTimes(1);
  expect(original.refreshTimeout).toBeUndefined();
});

test('a late invalid-token response retries with the renewed access token without refreshing again', async () => {
  const { client } = makeHarness();
  const key = AuthSessionStoreKey.Fortnite;
  const session = client.auth.sessions.get(key)!;
  const request = jest.spyOn(client.http, 'request').mockImplementationOnce(async () => {
    session.accessToken = 'renewed';
    throw invalidToken;
  }).mockResolvedValueOnce('success');

  await expect(client.http.epicgamesRequest({}, key)).resolves.toBe('success');
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[1][0].headers?.Authorization).toBe('bearer renewed');
});

test('logout before a queued refresh prevents a new token request and releases the lock', async () => {
  const { client } = makeHarness();
  const session = client.auth.sessions.get(AuthSessionStoreKey.Fortnite)!;
  const refresh = session.refresh();
  const logout = client.logout();

  await expect(refresh).rejects.toThrow('Authentication refresh cancelled');
  await logout;
  expect(session.refreshLock.isLocked).toBe(false);
  expect(session.refreshTimeout).toBeUndefined();
});
