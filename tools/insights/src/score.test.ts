import { describe, expect, it } from 'vitest';
import type { PostPerformance } from '@homelab/tool-sdk';
import { briefFrom, lessonsFromScoreboard, scorePosts } from './score.js';
import { lessonsPrompt, parseLessons, slug } from './index.js';

const NOW = new Date('2026-09-15T12:00:00Z');

function post(over: Partial<PostPerformance> & { views: number; hoursAgo: number; title: string }): PostPerformance {
  const { views, hoursAgo, title, ...rest } = over;
  return {
    postId: title,
    platform: 'YOUTUBE',
    externalId: title,
    url: null,
    title,
    caption: '',
    publishedAt: new Date(NOW.getTime() - hoursAgo * 3_600_000).toISOString(),
    credentialId: 'yt',
    accountLabel: 'Sabzi Squad',
    workflowRunId: null,
    videoArtifactId: null,
    thumbnailArtifactId: null,
    lengthSeconds: 40,
    latest: { views, likes: Math.round(views / 20), comments: 0, shares: null, saves: null, reach: null, watchTimeSeconds: null, avgViewSeconds: 20, followersGained: null, impressions: null, ctr: null, averageViewPercent: null, shortsViewedRate: null },
    viewsAt: { h1: null, h24: views, h72: null },
    hourOfWeek: [],
    trafficSources: [],
    idea: null,
    ...rest,
  };
}

describe('scorePosts', () => {
  it('judges against the channel median and names winners and losers', () => {
    const board = scorePosts(
      [
        post({ title: 'a', views: 100, hoursAgo: 48 }),
        post({ title: 'b', views: 400, hoursAgo: 48 }),
        post({ title: 'c', views: 20, hoursAgo: 48 }),
        post({ title: 'd', views: 110, hoursAgo: 48 }),
      ],
      { now: NOW },
    );
    expect(board.medians['YOUTUBE']).toBe(105);
    expect(board.winners.map((p) => p.title)).toEqual(['b']);
    expect(board.losers.map((p) => p.title)).toEqual(['c']);
    expect(board.posts[0]!.title).toBe('b');
    expect(board.posts[0]!.watchedShare).toBe(0.5);
    expect(board.posts[0]!.likeRate).toBe(0.05);
  });

  it('leaves out posts too young to judge, and says how many', () => {
    const board = scorePosts([post({ title: 'new', views: 5, hoursAgo: 2 }), post({ title: 'old', views: 5, hoursAgo: 30 })], { now: NOW });
    expect(board.tooYoung).toBe(1);
    expect(board.posts.map((p) => p.title)).toEqual(['old']);
  });

  it('on a channel with a zero median, any view is a winner', () => {
    const board = scorePosts([post({ title: 'a', views: 0, hoursAgo: 48 }), post({ title: 'b', views: 4, hoursAgo: 48 })], { now: NOW });
    expect(board.winners.map((p) => p.title)).toEqual(['b']);
  });

  it('reports the last experiment and how it did', () => {
    const board = scorePosts(
      [
        post({ title: 'old', views: 100, hoursAgo: 96, idea: { title: null, hook: null, theme: null, episode: 1, experiment: 'slow open', series: 's', arc: null, arcPosition: null, arcTitle: null } }),
        post({ title: 'new', views: 300, hoursAgo: 48, idea: { title: null, hook: 'Aloo!', theme: null, episode: 2, experiment: 'cold open on the shout', series: 's', arc: null, arcPosition: null, arcTitle: null } }),
        post({ title: 'mid', views: 120, hoursAgo: 72 }),
      ],
      { now: NOW },
    );
    expect(board.lastExperiment).toEqual({ experiment: 'cold open on the shout', verdict: 'winner', vsMedian: 2.5, title: 'new' });
    expect(board.bestHoursLocal).toEqual([board.posts.find((p) => p.title === 'new')!.hourLocal]);
  });

  it('reports the posting hour in the asked-for timezone', () => {
    const board = scorePosts([post({ title: 'a', views: 1, hoursAgo: 36 })], { now: NOW, timeZone: 'Asia/Kolkata' });
    // 2026-09-14T00:00Z is 05:30 IST.
    expect(board.posts[0]!.hourLocal).toBe(5);
  });

  it('prefers the audience\'s own watch hour over "when winners happened to post"', () => {
    const board = scorePosts(
      [
        post({ title: 'a', views: 400, hoursAgo: 48, hourOfWeek: [{ hour: 3, views: 50 }, { hour: 19, views: 900 }] }),
        post({ title: 'b', views: 100, hoursAgo: 48 }),
      ],
      { now: NOW },
    );
    expect(board.bestHoursFromAudience).toEqual([19, 3]);
  });

  it('reports no audience hours when no deep read ever fetched them', () => {
    const board = scorePosts([post({ title: 'a', views: 100, hoursAgo: 48 })], { now: NOW });
    expect(board.bestHoursFromAudience).toEqual([]);
  });

  it('passes CTR and average-view-percent straight through from the reader', () => {
    const board = scorePosts(
      [post({ title: 'a', views: 100, hoursAgo: 48, latest: { views: 100, likes: 5, comments: 0, shares: null, saves: null, reach: null, watchTimeSeconds: null, avgViewSeconds: 20, followersGained: null, impressions: 2000, ctr: 0.05, averageViewPercent: 0.4, shortsViewedRate: 0.6 } })],
      { now: NOW },
    );
    expect(board.posts[0]!.ctr).toBe(0.05);
    expect(board.posts[0]!.averageViewPercent).toBe(0.4);
  });
});

describe('lessons and brief', () => {
  it('writes a brief that says there is not enough data yet, and still names an experiment', () => {
    const board = scorePosts([], { now: NOW });
    const brief = briefFrom(lessonsFromScoreboard(board), board);
    expect(brief).toContain('Not enough data yet');
    expect(brief).toContain('EXPERIMENT: Open on the single most surprising moment');
    expect(brief.length).toBeLessThanOrEqual(1500);
  });

  it('keeps the last experiment when it won and drops it when it lost', () => {
    const won = scorePosts(
      [post({ title: 'w', views: 300, hoursAgo: 48, idea: { title: null, hook: null, theme: null, episode: 2, experiment: 'X', series: 's', arc: null, arcPosition: null, arcTitle: null } }), post({ title: 'o', views: 100, hoursAgo: 72 })],
      { now: NOW },
    );
    expect(lessonsFromScoreboard(won).experiment).toContain('Keep what the last episode tried (X)');
    const lost = scorePosts(
      [post({ title: 'l', views: 10, hoursAgo: 48, idea: { title: null, hook: null, theme: null, episode: 2, experiment: 'X', series: 's', arc: null, arcPosition: null, arcTitle: null } }), post({ title: 'o', views: 100, hoursAgo: 72 })],
      { now: NOW },
    );
    expect(lessonsFromScoreboard(lost).experiment).toContain('Drop what the last episode tried (X)');
  });

  it('bases bestHourLocal on the audience signal when it exists, falling back to winner-hour otherwise', () => {
    const withAudience = scorePosts([post({ title: 'a', views: 100, hoursAgo: 48, hourOfWeek: [{ hour: 7, views: 500 }] })], { now: NOW });
    expect(lessonsFromScoreboard(withAudience).bestHourLocal).toBe(7);

    const noAudience = scorePosts([post({ title: 'a', views: 400, hoursAgo: 48 }), post({ title: 'b', views: 100, hoursAgo: 48 })], { now: NOW });
    expect(lessonsFromScoreboard(noAudience).bestHourLocal).toBe(noAudience.bestHoursLocal[0]);
  });

  it('flags a weak thumbnail/title when the median CTR is low, even with no model call', () => {
    const latestWith = (ctr: number) => ({ views: 100, likes: 5, comments: 0, shares: null, saves: null, reach: null, watchTimeSeconds: null, avgViewSeconds: 20, followersGained: null, impressions: 2000, ctr, averageViewPercent: 0.4, shortsViewedRate: 0.6 });
    const weak = scorePosts(
      [post({ title: 'a', views: 100, hoursAgo: 48, latest: latestWith(0.01) }), post({ title: 'b', views: 100, hoursAgo: 48, latest: latestWith(0.015) })],
      { now: NOW },
    );
    expect(lessonsFromScoreboard(weak).titleRule).toContain('CTR is weak');

    const healthy = scorePosts(
      [post({ title: 'a', views: 100, hoursAgo: 48, latest: latestWith(0.08) }), post({ title: 'b', views: 100, hoursAgo: 48, latest: latestWith(0.09) })],
      { now: NOW },
    );
    expect(lessonsFromScoreboard(healthy).titleRule).not.toContain('CTR is weak');
  });

  it('caps the brief', () => {
    const many = Array.from({ length: 30 }, (_, i) => post({ title: `a very long title number ${i} that goes on and on about vegetables`, views: i * 50, hoursAgo: 48 }));
    const board = scorePosts(many, { now: NOW });
    expect(briefFrom(lessonsFromScoreboard(board), board).length).toBeLessThanOrEqual(1500);
  });
});

describe('the model\'s lessons', () => {
  const board = scorePosts([post({ title: 'a', views: 300, hoursAgo: 48 }), post({ title: 'b', views: 100, hoursAgo: 48 })], { now: NOW });
  const fallback = lessonsFromScoreboard(board);

  it('asks for JSON with the scoreboard in it', () => {
    const prompt = lessonsPrompt(board, fallback);
    expect(prompt).toContain('[winner] YOUTUBE "a"');
    expect(prompt).toContain('"experiment" — ONE sentence');
  });

  it('reads a fenced reply and falls back field by field', () => {
    const parsed = parseLessons('```json\n{"keep":["Open on the shout"],"stop":[],"experiment":"End on a question","bestHourLocal":9}\n```', fallback);
    expect(parsed).toEqual({
      keep: ['Open on the shout'],
      stop: [],
      experiment: 'End on a question',
      bestHourLocal: 9,
      titleRule: fallback.titleRule,
      hookRule: fallback.hookRule,
    });
  });

  it('refuses a reply with no keep or no experiment', () => {
    expect(parseLessons('{"keep":[],"experiment":"x"}', fallback)).toBeNull();
    expect(parseLessons('Sorry, something went wrong.', fallback)).toBeNull();
  });

  it('slugs a series name the way the idea node does', () => {
    expect(slug('Sabzi Squad')).toBe('sabzi-squad');
  });
});
