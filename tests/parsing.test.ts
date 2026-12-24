import { expect, jest, test } from '@jest/globals';
import { deflateSync } from 'zlib';
import Client from '../src/Client';
import STOMPMessage from '../src/stomp/STOMPMessage';
import Stats from '../src/structures/Stats';
import User from '../src/structures/user/User';
import { chunk, parseBlurlStream, parseM3U8File } from '../src/util/Util';

test('Blurl rejects corrupt compressed data and malformed JSON', async () => {
  const header = Buffer.alloc(8);
  await expect(parseBlurlStream(header)).rejects.toThrow();
  await expect(parseBlurlStream(Buffer.concat([header, deflateSync('{')]))).rejects.toBeInstanceOf(SyntaxError);
  await expect(parseBlurlStream(Buffer.concat([header, deflateSync('{"playlists":[]}')]))).resolves.toEqual({ playlists: [] });
});

test('M3U8 preserves valueless tags, scalar values, quoted commas and single or final attributes', () => {
  const playlist = parseM3U8File([
    '#EXTM3U',
    '#EXT-X-VERSION:4',
    '#EXT-X-INDEPENDENT-SEGMENTS',
    '#EXT-X-STREAM-INF:BANDWIDTH=800',
    'audio.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2400,CODECS="abc,xyz",RESOLUTION=1280x720',
    'video.m3u8',
  ].join('\r\n'));

  expect(playlist.VERSION).toBe('4');
  expect(playlist['INDEPENDENT-SEGMENTS']).toBe('');
  expect(playlist.streams).toEqual([
    { url: 'audio.m3u8', data: { BANDWIDTH: '800' } },
    { url: 'video.m3u8', data: { BANDWIDTH: '2400', CODECS: 'abc,xyz', RESOLUTION: '1280x720' } },
  ]);
});

test('STOMP handles heartbeats and keeps blank lines inside message bodies', () => {
  expect(STOMPMessage.fromString('\n').body).toBe('');
  expect(STOMPMessage.fromString('MESSAGE\nid:1\n\nfirst\n\nlast\0').body).toBe('first\n\nlast');
});

test('chunk rejects invalid sizes', () => {
  for (const size of [0, -1, 0.5, NaN, Infinity]) {
    expect(() => chunk([1, 2], size)).toThrow(RangeError);
  }
});

test('stats convert seconds and use retrieval time for an unrestricted end date', async () => {
  const client = new Client();
  const user = new User(client, { id: 'fixture' });
  const data = { accountId: user.id, stats: {}, startTime: 1700000000, endTime: 1700003600 };
  jest.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
  try {
    const stats = new Stats(client, data, user);
    expect(stats.startTime.toISOString()).toBe('2023-11-14T22:13:20.000Z');
    expect(stats.endTime.toISOString()).toBe('2023-11-14T23:13:20.000Z');

    const lifetime = new Stats(client, { ...data, startTime: 0, endTime: Number('9223372036854775807') }, user);
    expect(lifetime.startTime.getTime()).toBe(0);
    expect(lifetime.endTime.getTime()).toBe(Date.now());
    expect(lifetime.data.endTime).toBe(Number('9223372036854775807'));
  } finally {
    jest.useRealTimers();
    await client.logout();
  }
});
