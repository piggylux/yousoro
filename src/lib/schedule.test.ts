import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ANILIST_GRAPHQL_URL } from '#lib/anime-search.js';

let schedule: typeof import('./schedule.js');
const from = 1800000000;
const until = from + 28 * 86400;
const row = (mediaId = 1, episode = 3, airingAt = from + 100) => ({ mediaId, episode, airingAt });
const page = (rows: ReturnType<typeof row>[] = [], hasNextPage = false) =>
  Response.json({ data: { Page: { pageInfo: { hasNextPage }, airingSchedules: rows } } });
const sent = (call: number) => JSON.parse(vi.mocked(fetch).mock.calls[call][1]!.body as string);

beforeEach(async () => {
  vi.resetModules();
  vi.restoreAllMocks();
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async () => page())
  );
  schedule = await import('./schedule.js');
});

describe('asking AniList for the schedule from the browser', () => {
  it('asks anonymously for public airings only, with no credentials or referrer', async () => {
    await schedule.loadSchedule([1], from, until);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(url).toBe(ANILIST_GRAPHQL_URL);
    expect(init).toMatchObject({
      method: 'POST',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    expect(init!.headers).not.toHaveProperty('Authorization');
    const body = sent(0);
    expect(body.variables).toEqual({ ids: [1], from: from - 1, until, page: 1 });
    expect(body.query).toContain('airingSchedules');
    expect(body.query).not.toContain('MediaList');
  });

  it('keeps only requested anime airing inside the window, sorted, once each', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      page([
        row(2, 4, from + 50),
        row(),
        row(),
        row(99),
        row(1, 1, from - 1),
        row(1, 9, until),
        row(1, 2, from),
      ])
    );
    expect(await schedule.loadSchedule([1, 2], from, until)).toMatchObject({
      episodes: [
        { mediaId: 1, episode: 2, airsAt: from * 1000 },
        { mediaId: 2, episode: 4, airsAt: (from + 50) * 1000 },
        { mediaId: 1, episode: 3, airsAt: (from + 100) * 1000 },
      ],
      partial: false,
    });
  });

  it('pages through airings and stops at four requests for a batch, as partial', async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(page([row(1, 1)], true))
      .mockResolvedValueOnce(page([row(1, 2)], false));
    const complete = await schedule.loadSchedule([1], from, until);
    expect(complete.episodes.map((episode) => episode.episode)).toEqual([1, 2]);
    expect(complete.partial).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(sent(1).variables.page).toBe(2);

    vi.mocked(fetch).mockClear();
    vi.mocked(fetch).mockImplementation(async () => page([row(2)], true));
    expect(await schedule.loadSchedule([2], from, until)).toMatchObject({
      partial: true,
      partialReason: 'limit',
    });
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('keeps earlier pages when a later one fails, waiting as long as AniList asks', async () => {
    const now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(now);
    vi.mocked(fetch)
      .mockResolvedValueOnce(page([row()], true))
      .mockResolvedValueOnce(
        new Response('', { status: 429, headers: { 'X-RateLimit-Reset': `${now / 1000 + 30}` } })
      );
    expect(await schedule.loadSchedule([1], from, until)).toMatchObject({
      episodes: [{ mediaId: 1, episode: 3 }],
      partial: true,
      partialReason: 'unavailable',
      retryAfter: 30,
    });
    expect(schedule.getScheduleRetryAt()).toBe(now + 30_000);
  });

  it('treats an answer with errors as no answer', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      Response.json({ data: null, errors: [{ message: 'Internal Server Error' }] }, { status: 500 })
    );
    await expect(schedule.loadSchedule([1], from, until)).rejects.toBeInstanceOf(
      schedule.ScheduleUnavailable
    );
  });
});

describe('browser schedule cache', () => {
  it('expires a displayed fallback at its original 24-hour deadline', () => {
    const result = { episodes: [], partial: false, stale: true, fetchedAt: 1000 };
    expect(schedule.scheduleExpired(result, 86400999)).toBe(false);
    expect(schedule.scheduleExpired(result, 86401000)).toBe(true);
    expect(schedule.scheduleExpired({ ...result, stale: false }, 86401000)).toBe(false);
    expect(schedule.scheduleExpired(null, 86401000)).toBe(false);
  });

  it('coalesces identical requests regardless of ID order and reuses empty results across visits', async () => {
    await Promise.all([
      schedule.loadSchedule([2, 1, 1], from, until),
      schedule.loadSchedule([1, 2], from, until),
    ]);
    await schedule.loadSchedule([1, 2], from, until);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sent(0).variables.ids).toEqual([1, 2]);
  });

  it('refreshes complete results after one hour and isolates date ranges', async () => {
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    await schedule.loadSchedule([1], from, until);
    await schedule.loadSchedule([1], from + 1, until + 1);
    vi.spyOn(Date, 'now').mockReturnValue(now + 3600000);
    await schedule.loadSchedule([1], from, until);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('splits only at 500 IDs and skips empty lists', async () => {
    await schedule.loadSchedule([], from, until);
    expect(fetch).not.toHaveBeenCalled();
    await schedule.loadSchedule(
      Array.from({ length: 501 }, (_, i) => i + 1),
      from,
      until
    );
    expect([sent(0).variables.ids.length, sent(1).variables.ids.length]).toEqual([500, 1]);
  });

  it('reuses partial results briefly without treating them as complete and allows a retry', async () => {
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    vi.mocked(fetch)
      .mockResolvedValueOnce(page([], true))
      .mockRejectedValueOnce(new Error('offline'));
    expect((await schedule.loadSchedule([1], from, until)).partial).toBe(true);
    expect((await schedule.loadSchedule([1], from, until)).partial).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
    vi.spyOn(Date, 'now').mockReturnValue(now + 30000);
    expect((await schedule.loadSchedule([1], from, until)).partial).toBe(false);
    await schedule.loadSchedule([1], from, until, true);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('retries an incomplete batch immediately without reloading complete batches', async () => {
    const ids = Array.from({ length: 501 }, (_, i) => i + 1);
    vi.mocked(fetch)
      .mockResolvedValueOnce(page())
      .mockResolvedValueOnce(page([], true))
      .mockRejectedValueOnce(new Error('offline'));
    await schedule.loadSchedule(ids, from, until);
    await schedule.loadSchedule(ids, from, until, true);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(sent(3).variables.ids).toEqual([501]);
  });

  it('respects the reset time for retries and other lookups', async () => {
    const now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(now);
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response('', { status: 429, headers: { 'X-RateLimit-Reset': `${now / 1000 + 20}` } })
    );
    await expect(schedule.loadSchedule([1], from, until)).rejects.toMatchObject({
      retryAt: now + 20000,
    });
    await expect(schedule.loadSchedule([2], from, until, true)).rejects.toMatchObject({
      retryAt: now + 20000,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.spyOn(Date, 'now').mockReturnValue(now + 20000);
    await schedule.loadSchedule([1], from, until);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('preserves earlier batches if a later batch fails', async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(page([row()]))
      .mockRejectedValueOnce(new Error('offline'));
    expect(
      await schedule.loadSchedule(
        Array.from({ length: 501 }, (_, i) => i + 1),
        from,
        until
      )
    ).toMatchObject({
      episodes: [{ mediaId: 1, episode: 3, airsAt: (from + 100) * 1000 }],
      partial: true,
      partialReason: 'unavailable',
    });
  });

  it('does not cache network failures as empty schedules', async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new Error('offline'));
    await expect(schedule.loadSchedule([1], from, until)).rejects.toBeInstanceOf(
      schedule.ScheduleUnavailable
    );
    await schedule.loadSchedule([1], from, until);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('uses a labelled stale fallback for 24 hours without extending its life after failed refreshes', async () => {
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    vi.mocked(fetch).mockResolvedValueOnce(page([row()]));
    await schedule.loadSchedule([1], from, until);
    vi.spyOn(Date, 'now').mockReturnValue(now + 3600000);
    vi.mocked(fetch).mockRejectedValueOnce(new Error('offline'));
    expect(await schedule.loadSchedule([1], from, until)).toMatchObject({
      stale: true,
      fetchedAt: now,
      episodes: [{ mediaId: 1, episode: 3, airsAt: (from + 100) * 1000 }],
    });
    await schedule.loadSchedule([1], from, until);
    expect(fetch).toHaveBeenCalledTimes(2);
    vi.spyOn(Date, 'now').mockReturnValue(now + 86400000);
    vi.mocked(fetch).mockRejectedValueOnce(new Error('offline'));
    await expect(schedule.loadSchedule([1], from, until)).rejects.toBeInstanceOf(
      schedule.ScheduleUnavailable
    );
  });

  it('keeps earlier airings, labelled stale, when a refresh loses a later page', async () => {
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    vi.mocked(fetch)
      .mockResolvedValueOnce(page([row(1, 1)], true))
      .mockResolvedValueOnce(page([row(1, 2, from + 200)]));
    await schedule.loadSchedule([1], from, until);
    vi.spyOn(Date, 'now').mockReturnValue(now + 3600000);
    vi.mocked(fetch)
      .mockResolvedValueOnce(page([row(1, 1)], true))
      .mockRejectedValueOnce(new Error('offline'));
    expect(await schedule.loadSchedule([1], from, until)).toMatchObject({
      episodes: [{ episode: 1 }, { episode: 2 }],
      partial: true,
      stale: true,
      fetchedAt: now,
    });
  });

  it('lets a successful retry replace stale data', async () => {
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    await schedule.loadSchedule([1], from, until);
    vi.spyOn(Date, 'now').mockReturnValue(now + 3600000);
    vi.mocked(fetch).mockRejectedValueOnce(new Error('offline'));
    expect((await schedule.loadSchedule([1], from, until)).stale).toBe(true);
    const fresh = await schedule.loadSchedule([1], from, until, true);
    expect(fresh.stale).toBeUndefined();
    expect(fresh.fetchedAt).toBe(now + 3600000);
  });
});
