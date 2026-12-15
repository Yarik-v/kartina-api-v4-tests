import { test, expect } from '../fixtures';
import { expectError, expectResponse, recordKnownIssue } from '../../src/assertions';
import { apiPath, type V4ApiClient } from '../../src/client';
import { v4ProtectCode } from '../../src/config';
import { TELETEKA_EPG_SPAN, TELETEKA_SAMPLE, isTeletekaStub, programmesWithoutRecording, teletekaChannels } from '../../src/teleteka.mjs';
import type { ChannelEpg, ChannelListCard, ChannelsList, EpgProgramme, Page, PlaybackStream } from '../../src/types';

const DAY = 24 * 60 * 60;
const now = () => Math.floor(Date.now() / 1000);
const NOT_A_CHANNEL = 999999999;

const playableChannel = (list: ChannelsList, extra: (c: ChannelListCard) => boolean = () => true) =>
  list.items.find((c) => c.playable && !c.access.protected && extra(c));

// No traces in this file: some requests carry the protect code (trace can't be
// switched off for a describe group alone).
test.use({ trace: 'off' });

test.describe('GET /channels', () => {
  test('lists every channel once, with its own play, EPG and favorite links', { tag: '@CH-01' }, async ({ api }) => {
    const body = await expectResponse<ChannelsList>(await api.getChannels(), 'getChannels', 200);
    expect(body.count).toBe(body.items.length);
    expect(body.count).toBeGreaterThan(0);
    expect(new Set(body.items.map((c) => c.id)).size, 'unique ids').toBe(body.count);
    for (const channel of body.items) {
      expect(channel.play_url).toBe(`/api/v4/channels/${channel.id}/play`);
      expect(channel.epg_url).toBe(`/api/v4/channels/${channel.id}/epg`);
      if (channel.favorite_url) expect(channel.favorite_url).toBe(`/api/v4/channels/${channel.id}/favorite`);
    }
  });

  test('every group_id is a channel group of the TV page', { tag: '@CH-02' }, async ({ api, channels }) => {
    const tv = await expectResponse<Page>(await api.getTvPage(), 'getTvPage', 200);
    const groups = new Set(tv.items.map((block) => block.id));
    const orphans = channels.items.filter((c) => !groups.has(c.group_id));
    expect(orphans.map((c) => `${c.id} (group ${c.group_id})`), 'channels whose group is not on the TV page').toEqual([]);
  });

  test('hidden channels are not listed without show=1', { tag: '@CH-03' }, async ({ channels }) => {
    expect(channels.items.filter((c) => c.access.hidden).map((c) => c.id)).toEqual([]);
  });

  test('show=1 without the protect code answers 400 E_NEED_PARAM', { tag: '@CH-04' }, async ({ api }) => {
    const body = await expectError(await api.getChannels({ params: { show: 1 } }), 'getChannels', 400, 'E_NEED_PARAM');
    expect(body.error.details.description).toContain('protect');
  });
});

test.describe('GET /channels/{id}/epg', () => {
  test('returns the channel and its programmes in broadcast order, within the documented window', { tag: '@CH-05' }, async ({ api, channels }) => {
    const channel = playableChannel(channels)!;
    const body = await expectResponse<ChannelEpg>(await api.getChannelEpg(channel.id), 'getChannelEpg', 200);

    expect(body.channel.id).toBe(channel.id);
    expect(body.count).toBe(body.items.length);
    expect(body.count).toBeGreaterThan(0);
    for (const [i, programme] of body.items.entries()) {
      expect(programme.ends_at, `programme ${i} ends after it starts`).toBeGreaterThan(programme.starts_at);
      if (i > 0) expect(programme.starts_at, `programme ${i} in order`).toBeGreaterThanOrEqual(body.items[i - 1].starts_at);
    }
    // At most now − 14 days … now + 8 days, per the docs.
    expect(body.items[0].starts_at).toBeGreaterThanOrEqual(now() - 15 * DAY);
    expect(body.items.at(-1)!.starts_at).toBeLessThanOrEqual(now() + 8 * DAY);
  });

  test('from / to narrow the guide to that window', { tag: '@CH-06' }, async ({ api, channels }) => {
    const channel = playableChannel(channels)!;
    const from = now() - 6 * 60 * 60;
    const to = now();
    const body = await expectResponse<ChannelEpg>(await api.getChannelEpg(channel.id, { from, to }), 'getChannelEpg', 200);
    expect(body.count).toBeGreaterThan(0);
    for (const programme of body.items) {
      expect(programme.ends_at, 'ends after `from`').toBeGreaterThan(from);
      expect(programme.starts_at, 'starts before `to`').toBeLessThanOrEqual(to);
    }
  });

  test('title_id narrows the guide to the airings of that title', { tag: '@CH-09' }, async ({ api, channels }) => {
    const channel = playableChannel(channels)!;
    const epg = await expectResponse<ChannelEpg>(await api.getChannelEpg(channel.id, { from: now() - DAY, to: now() }), 'getChannelEpg', 200);
    // Placeholder programmes («Программа передач отсутствует.») have no title_id.
    const programme = epg.items.find((p) => p.title_id != null);
    test.skip(!programme, `Channel ${channel.id} has no titled programme in the last day`);
    const body = await expectResponse<ChannelEpg>(await api.getChannelEpg(channel.id, { title_id: programme!.title_id! }), 'getChannelEpg', 200);
    expect(body.items.map((p) => p.starts_at), `airings of title ${programme!.title_id}`).toContain(programme!.starts_at);
    for (const p of body.items) expect(p.title_id, `${p.title} at ${p.starts_at}`).toBe(programme!.title_id);
  });

  test('timeshift keeps the real broadcast times', { tag: '@CH-09' }, async ({ api, channels }) => {
    // Documented: "Times are real broadcast times", whatever the variant; with a
    // timeshift only the edges of the window move.
    const channel = playableChannel(channels)!;
    const at = now();
    const window = { from: at - DAY, to: at + DAY };
    const plain = await expectResponse<ChannelEpg>(await api.getChannelEpg(channel.id, window), 'getChannelEpg', 200);
    const shifted = await expectResponse<ChannelEpg>(await api.getChannelEpg(channel.id, { ...window, timeshift: 3 }), 'getChannelEpg', 200);
    const key = (p: EpgProgramme) => `${p.starts_at} ${p.title}`;
    const middle = plain.items.filter((p) => p.starts_at > window.from + DAY / 2 && p.ends_at < window.to - DAY / 2);
    expect(middle.length, 'programmes in the middle of the window').toBeGreaterThan(0);
    const shiftedKeys = new Set(shifted.items.map(key));
    expect(middle.map(key).filter((k) => !shiftedKeys.has(k)), 'programmes moved or missing with timeshift=3').toEqual([]);
  });

  test('timeshift takes 0 to 12 hours, anything else answers 400 E_NEED_PARAM', { tag: '@CH-27' }, async ({ api, channels }) => {
    const channel = playableChannel(channels)!;
    for (const timeshift of [0, 12]) {
      await expectResponse<ChannelEpg>(await api.getChannelEpg(channel.id, { timeshift }), 'getChannelEpg', 200);
    }
    for (const timeshift of [-1, 13, 'x']) {
      await expectError(await api.getChannelEpg(channel.id, { timeshift }), 'getChannelEpg', 400, 'E_NEED_PARAM');
    }
  });

  test('a programme with a title links to every airing of that title through blue_button', { tag: '@CH-28' }, async ({ api, channels }) => {
    const channel = playableChannel(channels)!;
    const at = now();
    const body = await expectResponse<ChannelEpg>(await api.getChannelEpg(channel.id, { from: at - DAY, to: at + DAY }), 'getChannelEpg', 200);
    const titled = body.items.filter((p) => p.title_id != null);
    test.skip(titled.length === 0, `Channel ${channel.id} has no titled programme around now`);
    for (const p of body.items) {
      if (p.title_id == null) expect(p.blue_button, `${p.title} at ${p.starts_at} has no title`).toBeUndefined();
      else expect(p.blue_button, `${p.title} at ${p.starts_at}`).toBe(`/api/v4/channels/${channel.id}/epg?title_id=${p.title_id}`);
    }

    // The link answers with the title's airings, and those no longer link to themselves.
    const airings = await expectResponse<ChannelEpg>(await api.getChannelEpg(channel.id, { title_id: titled[0].title_id! }), 'getChannelEpg', 200);
    expect(airings.items.map((p) => p.starts_at)).toContain(titled[0].starts_at);
    for (const p of airings.items) expect(p.blue_button, `${p.title} at ${p.starts_at} in a guide filtered by title_id`).toBeUndefined();
  });

  test('relevant returns only the listed airings, in the listed order, and skips unknown ones', { tag: '@CH-29' }, async ({ api, channels }) => {
    const channel = playableChannel(channels)!;
    const at = now();
    const body = await expectResponse<ChannelEpg>(await api.getChannelEpg(channel.id, { from: at - DAY, to: at + DAY }), 'getChannelEpg', 200);
    // Episodes come first in season/episode order, so pick programmes that are not episodes.
    const plain = body.items.filter((p) => p.title_id != null && p.season == null && p.episode == null).map((p) => p.starts_at);
    test.skip(plain.length < 3, `Channel ${channel.id} has fewer than 3 programmes that are not episodes around now`);
    const listed = [plain[2], plain[0], plain[1]];

    const some = await expectResponse<ChannelEpg>(await api.getChannelEpg(channel.id, { relevant: listed.join(',') }), 'getChannelEpg', 200);
    expect(some.items.map((p) => p.starts_at)).toEqual(listed);
    expect(some.count).toBe(listed.length);

    const unknown = await expectResponse<ChannelEpg>(await api.getChannelEpg(channel.id, { relevant: `${listed[0]},999999999` }), 'getChannelEpg', 200);
    expect(unknown.items.map((p) => p.starts_at)).toEqual([listed[0]]);

    for (const relevant of ['abc', '0,1', '']) {
      await expectError(await api.getChannelEpg(channel.id, { relevant }), 'getChannelEpg', 400, 'E_NEED_PARAM');
    }
  });

  test('a non-numeric id answers 404', { tag: '@CH-07' }, async ({ api }) => {
    await expectError(await api.getChannelEpg('playwright'), 'getChannelEpg', 404);
  });

  test('a channel outside the packet answers 403', { tag: '@CH-08' }, async ({ api }) => {
    await expectError(await api.getChannelEpg(NOT_A_CHANNEL), 'getChannelEpg', 403);
  });
});

test.describe('GET /channels/{id}/play', () => {
  test('a playable channel answers with a stream URL', { tag: '@CH-10' }, async ({ api, channels }) => {
    const channel = playableChannel(channels)!;
    const body = await expectResponse<PlaybackStream>(await api.playChannel(channel.id), 'playChannel', 200);
    expect(body.url).toBeTruthy();
  });

  test('a protected channel without the protect code answers 403 E_CURRENT_PASS_BAD', { tag: '@CH-11' }, async ({ api, channels }) => {
    const channel = channels.items.find((c) => c.access.protected);
    test.skip(!channel, 'No protected channel in the packet');
    await expectError(await api.playChannel(channel!.id), 'playChannel', 403, 'E_CURRENT_PASS_BAD');
  });

  test('a protected channel plays with the protect code', { tag: '@CH-12' }, async ({ api, channels }) => {
    test.skip(!v4ProtectCode, 'V4_PROTECT_CODE is not set in .env');
    const channel = channels.items.find((c) => c.access.protected && c.playable);
    test.skip(!channel, 'No playable protected channel in the packet');
    await expectResponse(await api.playChannel(channel!.id, { protect: v4ProtectCode }), 'playChannel', 200);
  });

  test('a channel outside the packet answers 403 E_NOT_ALLOWED', { tag: '@CH-13' }, async ({ api }) => {
    await expectError(await api.playChannel(NOT_A_CHANNEL), 'playChannel', 403, 'E_NOT_ALLOWED');
  });

  test('a non-numeric id answers 404', { tag: '@CH-14' }, async ({ api }) => {
    await expectError(await api.playChannel('playwright'), 'playChannel', 404);
  });
});

test.describe('archive and teleteka', () => {
  // A past programme's play_url points at the teleteka when there's a recording, at
  // the archive otherwise; the two endpoints never fall back to each other.
  test('every past programme links to its teleteka recording or its archive', { tag: '@CH-15' }, async ({ api, channels }) => {
    const channel = playableChannel(channels)!;
    const epg = await expectResponse<ChannelEpg>(await api.getChannelEpg(channel.id, { from: now() - DAY, to: now() }), 'getChannelEpg', 200);
    for (const programme of epg.items.filter((p) => p.ends_at < now())) {
      const kind = programme.teleteka ? 'teleteka' : 'archive';
      expect(programme.play_url).toBe(`/api/v4/channels/${channel.id}/${kind}/${programme.starts_at}`);
    }
  });

  test('GET .../archive/{timestamp} of a programme that ended hours ago answers with a stream', { tag: '@CH-16' }, async ({ api, channels }) => {
    const channel = playableChannel(channels, (c) => c.capabilities.archive);
    test.skip(!channel, 'No unprotected archive channel');
    const epg = await expectResponse<ChannelEpg>(
      await api.getChannelEpg(channel!.id, { from: now() - DAY, to: now() - 3 * 60 * 60 }),
      'getChannelEpg',
      200,
    );
    // Hours, not minutes, ago: a programme enters the archive only after `catchup.delay`.
    const programme = epg.items.find((p) => p.ends_at < now() - 3 * 60 * 60);
    test.skip(!programme, 'No programme in the archive window');
    await expectResponse<PlaybackStream>(await api.playChannelArchive(channel!.id, programme!.starts_at), 'playChannelArchive', 200);
  });

  test('a protected channel\'s recordings need the protect code: 403 E_CURRENT_PASS_BAD without it, a stream with it', { tag: '@CH-21' }, async ({
    api,
    channels,
  }) => {
    test.skip(!v4ProtectCode, 'V4_PROTECT_CODE is not set in .env');
    const channel = channels.items.find((c) => c.access.protected && c.playable && c.capabilities.archive);
    test.skip(!channel, 'No playable protected channel with an archive');
    const { id } = channel!;
    const epg = await expectResponse<ChannelEpg>(await api.getChannelEpg(id, { from: now() - DAY, to: now() }), 'getChannelEpg', 200);
    // Hours ago, as in CH-16: a programme enters the archive only after `catchup.delay`.
    const archived = epg.items.find((p) => p.ends_at < now() - 3 * 60 * 60);
    test.skip(!archived, `Channel ${id} has no programme in the archive window`);
    await expectError(await api.playChannelArchive(id, archived!.starts_at), 'playChannelArchive', 403, 'E_CURRENT_PASS_BAD');
    await expectResponse<PlaybackStream>(await api.playChannelArchive(id, archived!.starts_at, { protect: v4ProtectCode }), 'playChannelArchive', 200);
    // The teleteka too, where the channel has a recording.
    const recorded = epg.items.find((p) => p.teleteka && p.playable && p.ends_at < now());
    if (recorded) {
      await expectError(await api.playChannelTeleteka(id, recorded.starts_at), 'playChannelTeleteka', 403, 'E_CURRENT_PASS_BAD');
      await expectResponse<PlaybackStream>(await api.playChannelTeleteka(id, recorded.starts_at, { protect: v4ProtectCode }), 'playChannelTeleteka', 200);
    }
  });

  // `play_url` of a programme on air is the archive, from `starts_at` — or, for a
  // programme that began before the client enabled catch-up, from that moment.
  test('a programme on air plays from the archive through its play_url', { tag: '@CH-25' }, async ({ api, channels }) => {
    // Not every channel has a programme on air (guide gaps): look through the first ones.
    let found: { channelId: string; onAir: EpgProgramme } | undefined;
    for (const channel of channels.items.filter((c) => c.playable && !c.access.protected && c.capabilities.archive).slice(0, 10)) {
      const epg = await expectResponse<ChannelEpg>(await api.getChannelEpg(channel.id, { from: now() - DAY, to: now() }), 'getChannelEpg', 200);
      const t = now();
      const onAir = epg.items.find((p) => p.starts_at <= t - 60 && t + 60 < p.ends_at);
      if (onAir) {
        found = { channelId: channel.id, onAir };
        break;
      }
    }
    test.skip(!found, 'None of the first archive channels has a programme on air');
    const { channelId, onAir } = found!;

    expect(onAir.playable, 'a programme on air of an archive channel can play').toBe(true);
    const match = onAir.play_url.match(new RegExp(`^/api/v4/channels/${channelId}/archive/(\\d+)$`));
    expect(match, `play_url ${onAir.play_url} is the archive`).not.toBeNull();
    const timestamp = Number(match![1]);
    expect(timestamp, 'the moment to play from is not before the programme').toBeGreaterThanOrEqual(onAir.starts_at);
    expect(timestamp, 'and is inside it').toBeLessThan(onAir.ends_at);
    await expectResponse<PlaybackStream>(await api.raw('GET', apiPath(onAir.play_url)), 'playChannelArchive', 200);
  });

  test('a programme that has not started is not playable', { tag: '@CH-26' }, async ({ api, channels }) => {
    const channel = playableChannel(channels, (c) => c.capabilities.archive);
    test.skip(!channel, 'No unprotected archive channel');
    const epg = await expectResponse<ChannelEpg>(await api.getChannelEpg(channel!.id, { from: now(), to: now() + DAY }), 'getChannelEpg', 200);
    const upcoming = epg.items.filter((p) => p.starts_at > now());
    test.skip(upcoming.length === 0, `Channel ${channel!.id} has no programme ahead`);
    for (const programme of upcoming) expect(programme.playable, `${programme.title} at ${programme.starts_at}`).toBe(false);
  });

  test('archive of a channel without archive answers 400', { tag: '@CH-17' }, async ({ api, channels }) => {
    const channel = playableChannel(channels, (c) => !c.capabilities.archive);
    test.skip(!channel, 'Every unprotected channel has an archive');
    await expectError(await api.playChannelArchive(channel!.id, now() - 3 * 60 * 60), 'playChannelArchive', 400);
  });

  test('a teleteka recording plays through its play_url', { tag: '@CH-18' }, async ({ api, channels }) => {
    // Teleteka recordings are on some channels only; look through the first ones.
    for (const channel of channels.items.filter((c) => c.playable && !c.access.protected).slice(0, 10)) {
      const epg = await expectResponse<ChannelEpg>(
        await api.getChannelEpg(channel.id, { from: now() - DAY, to: now() }),
        'getChannelEpg',
        200,
      );
      const programme = epg.items.find((p) => p.teleteka && p.playable && p.ends_at < now());
      if (!programme) continue;
      await expectResponse(await api.raw('GET', apiPath(programme.play_url)), 'playChannelTeleteka', 200);
      return;
    }
    test.skip(true, 'No playable teleteka recording on the first channels');
  });

  test('teleteka of a programme without a recording still plays a stub for some programmes (known API bug, partly fixed)', { tag: ['@CH-19', '@pinned'] }, async ({
    api,
    channels,
  }) => {
    // Documented: 403 E_ARCHIVE_NOT_AVAILABLE. Until the staging deploy of 21.10.2026
    // every such programme got 200 with a stub clip (`.../zaglushka/...`); since then
    // some get the 403 and some still the stub, even on one channel. The test checks
    // the sample from src/teleteka.mjs (shared with the bug report): a 403 must be the
    // documented one, and it stays green while any programme gets the stub. Once none
    // does it fails: then assert the 403 for all of them. Some get a real recording
    // instead (an earlier showing, as reruns with `teleteka: true` do), although the EPG
    // says there is none: counted apart, neither the stub nor the fix.
    // Up to 52 sequential requests (12.9 s on a good day): on a slow staging the
    // default 30 s would time out, and a red pinned test reads as "fixed".
    test.setTimeout(90_000);
    const outcomes: { channel: string; startsAt: number; outcome: 'documented' | 'stub' | 'recording' }[] = [];
    for (const channel of teletekaChannels(channels.items)) {
      const epg = await expectResponse<ChannelEpg>(
        await api.getChannelEpg(channel.id, { from: now() - TELETEKA_EPG_SPAN, to: now() }),
        'getChannelEpg',
        200,
      );
      for (const programme of programmesWithoutRecording(epg.items, now())) {
        const res = await api.playChannelTeleteka(channel.id, programme.starts_at);
        if (res.status() === 403) {
          await expectError(res, 'playChannelTeleteka', 403, 'E_ARCHIVE_NOT_AVAILABLE');
          outcomes.push({ channel: channel.title, startsAt: programme.starts_at, outcome: 'documented' });
        } else {
          const body = await expectResponse<PlaybackStream>(res, 'playChannelTeleteka', 200);
          outcomes.push({ channel: channel.title, startsAt: programme.starts_at, outcome: isTeletekaStub(body.url) ? 'stub' : 'recording' });
        }
      }
      if (outcomes.length >= TELETEKA_SAMPLE.total) break;
    }
    test.skip(outcomes.length === 0, 'No past programme without a recording on the first channels');

    const stubs = outcomes.filter((o) => o.outcome === 'stub');
    const recordings = outcomes.filter((o) => o.outcome === 'recording');
    expect(stubs.length, `the stub is gone for all ${outcomes.length} programmes: the bug is fixed`).toBeGreaterThan(0);
    const channelsOf = (list: typeof outcomes) => [...new Set(list.map((o) => o.channel))].join(', ');
    recordKnownIssue(
      `teleteka-stub: ${stubs.length} of ${outcomes.length} programmes without a recording still get a 200 stub clip instead of 403 E_ARCHIVE_NOT_AVAILABLE (${channelsOf(stubs)})` +
        (recordings.length ? `; ${recordings.length} get a recording although the EPG marks them teleteka: false (${channelsOf(recordings)})` : ''),
    );
  });

  test('a timestamp no programme starts at answers 404 E_WRONG_ID', { tag: '@CH-20' }, async ({ api, channels }) => {
    const channel = playableChannel(channels)!;
    const body = await expectError(await api.playChannelTeleteka(channel.id, 1), 'playChannelTeleteka', 404, 'E_WRONG_ID');
    expect(body.error.details.description).toBe('Program not found');
  });
});

// Hiding needs the protect code, and DELETE /channels/hidden clears every rule of the
// account. So every test here, negative ones included, runs only with the code and
// only while nothing is hidden: if the server wrongly accepts a request without the
// code, nothing of the account's is lost. `undo` unhides what a test may have hidden.
test.describe('hidden channels', { tag: '@mutates' }, () => {
  async function skipUnlessNothingHidden(api: V4ApiClient): Promise<void> {
    test.skip(!v4ProtectCode, "V4_PROTECT_CODE is not set in .env: the account's hidden channels can't be checked first");
    const all = await expectResponse<ChannelsList>(
      await api.getChannels({ params: { show: 1, protect: v4ProtectCode } }),
      'getChannels',
      200,
    );
    test.skip(all.items.some((c) => c.access.hidden), 'The account hides channels of its own; not touching them');
  }

  const unhide = async (api: V4ApiClient, id: string) => {
    expect((await api.unhideChannel(id, { code: v4ProtectCode })).status(), `unhide channel ${id}`).toBe(204);
  };

  test('PUT /channels/{id}/hidden without the protect code answers 400', { tag: '@CH-22' }, async ({ api, channels, undo }) => {
    await skipUnlessNothingHidden(api);
    const channel = playableChannel(channels);
    test.skip(!channel, 'No playable unprotected channel in the packet');
    undo(() => unhide(api, channel!.id));
    await expectError(await api.hideChannel(channel!.id, {}), 'hideChannel', 400);
  });

  test('DELETE /channels/hidden without the protect code answers 400', { tag: '@CH-23' }, async ({ api }) => {
    await skipUnlessNothingHidden(api);
    await expectError(await api.clearHiddenChannels({}), 'clearHiddenChannels', 400);
  });

  test('hide, list with show=1, unhide and reset', { tag: '@CH-24' }, async ({ api, channels, undo }) => {
    await skipUnlessNothingHidden(api);
    const channel = playableChannel(channels);
    test.skip(!channel, 'No playable unprotected channel in the packet');
    const { id } = channel!;
    const code = { code: v4ProtectCode };
    undo(() => unhide(api, id));

    await expectResponse(await api.hideChannel(id, code), 'hideChannel', 204);
    await expectResponse(await api.hideChannel(id, code), 'hideChannel', 204);

    const visible = await expectResponse<ChannelsList>(await api.getChannels(), 'getChannels', 200);
    expect(visible.items.map((c) => c.id), 'gone from the plain list').not.toContain(id);
    const all = await expectResponse<ChannelsList>(
      await api.getChannels({ params: { show: 1, protect: v4ProtectCode } }),
      'getChannels',
      200,
    );
    expect(all.items.find((c) => c.id === id)?.access.hidden, 'listed as hidden with show=1').toBe(true);

    await expectResponse(await api.unhideChannel(id, code), 'unhideChannel', 204);
    const again = await expectResponse<ChannelsList>(await api.getChannels(), 'getChannels', 200);
    expect(again.items.map((c) => c.id), 'back in the plain list').toContain(id);

    await expectResponse(await api.hideChannel(id, code), 'hideChannel', 204);
    await expectResponse(await api.clearHiddenChannels(code), 'clearHiddenChannels', 204);
    const reset = await expectResponse<ChannelsList>(await api.getChannels(), 'getChannels', 200);
    expect(reset.items.map((c) => c.id), 'back after the reset').toContain(id);
  });
});
