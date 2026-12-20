import { describe, expect, it } from 'vitest';
import {
  isReelApprovalContext,
  replacedTopicOf,
  isStoryApproval,
  normaliseReviewPrefs,
  reelApprovalComment,
  reelFrequencyDays,
  reviewPrefsSchema,
  STORY_APPROVAL_CATEGORY,
  topicKey,
  wantsAccountAlerts,
  wantsReview,
} from './review-topics.js';

const prefs = { reviewsEnabled: true, reviewTopics: ['kitchen tips'], reviewUncategorised: false };

describe('review topics', () => {
  it('matches a topic whatever its case and spacing', () => {
    expect(topicKey('  Kitchen   Tips ')).toBe('kitchen tips');
    expect(wantsReview(prefs, 'Kitchen Tips')).toBe(true);
    expect(wantsReview(prefs, ' kitchen  tips')).toBe(true);
  });

  it('is opt-in: an unticked topic is silent', () => {
    expect(wantsReview(prefs, 'Space facts')).toBe(false);
    expect(wantsReview({ ...prefs, reviewTopics: [] }, 'Kitchen Tips')).toBe(false);
  });

  it('sends a review with no topic only to a phone that asked for "Other"', () => {
    expect(wantsReview(prefs, null)).toBe(false);
    expect(wantsReview(prefs, '   ')).toBe(false);
    expect(wantsReview({ ...prefs, reviewUncategorised: true }, null)).toBe(true);
  });

  it('the master switch silences everything', () => {
    expect(wantsReview({ reviewsEnabled: false, reviewTopics: ['kitchen tips'], reviewUncategorised: true }, 'Kitchen Tips')).toBe(false);
    expect(wantsReview({ reviewsEnabled: false, reviewTopics: [], reviewUncategorised: true }, null)).toBe(false);
  });

  it('stores keys, deduplicated', () => {
    expect(normaliseReviewPrefs({ ...prefs, reviewTopics: ['Kitchen Tips', 'kitchen tips', 'B'] }).reviewTopics).toEqual(['b', 'kitchen tips']);
  });
});

describe('account alerts', () => {
  it('ring only a phone that turned them on', () => {
    expect(wantsAccountAlerts({ accountAlerts: true })).toBe(true);
    expect(wantsAccountAlerts({ accountAlerts: false })).toBe(false);
    expect(wantsAccountAlerts({})).toBe(false);
  });

  it('are kept through normalising, and an older app may leave them out', () => {
    expect(normaliseReviewPrefs({ reviewsEnabled: true, reviewTopics: [], reviewUncategorised: false, accountAlerts: true }).accountAlerts).toBe(true);
    expect(reviewPrefsSchema.safeParse({ reviewsEnabled: true, reviewTopics: [], reviewUncategorised: false }).success).toBe(true);
  });
});

describe('isStoryApproval', () => {
  it("is a story's go-ahead, matched like any topic, and nothing else", () => {
    expect(isStoryApproval({ category: STORY_APPROVAL_CATEGORY })).toBe(true);
    expect(isStoryApproval({ category: ' story ' })).toBe(true);
    expect(isStoryApproval({ category: 'Long story' })).toBe(false);
    expect(isStoryApproval({ category: null })).toBe(false);
    expect(isStoryApproval({})).toBe(false);
  });
});

describe('isReelApprovalContext', () => {
  it('recognises a reel review and nothing else', () => {
    expect(isReelApprovalContext({ kind: 'reel-approval', sourceUrl: 'https://instagram.com/reel/abc' })).toBe(true);
    expect(isReelApprovalContext({ kind: 'reel-approval' })).toBe(false); // no sourceUrl
    expect(isReelApprovalContext({ kind: 'something-else', sourceUrl: 'x' })).toBe(false);
    expect(isReelApprovalContext(null)).toBe(false);
    expect(isReelApprovalContext(undefined)).toBe(false);
    expect(isReelApprovalContext('reel-approval')).toBe(false);
  });
});

describe('reelApprovalComment', () => {
  it('is the exact shape the decide endpoint reads back (approvals.service.ts channelsFromComment)', () => {
    const comment = reelApprovalComment({ youtubeChannel: 'cred-abc123' });
    expect(JSON.parse(comment)).toEqual({ channels: { youtubeChannel: 'cred-abc123' } });
  });

  it('carries both channels, or neither, exactly as chosen', () => {
    expect(JSON.parse(reelApprovalComment({ youtubeChannel: 'yt-1', facebookPage: 'fb-1' }))).toEqual({
      channels: { youtubeChannel: 'yt-1', facebookPage: 'fb-1' },
    });
    expect(JSON.parse(reelApprovalComment({}))).toEqual({ channels: {} });
  });

  it('carries the chosen frequency alongside the channels', () => {
    expect(JSON.parse(reelApprovalComment({ facebookPage: 'fb-1', frequency: 'weekly' }))).toEqual({
      channels: { facebookPage: 'fb-1', frequency: 'weekly' },
    });
  });
});

describe('reelFrequencyDays', () => {
  it('maps each frequency to its posting weekdays, every day being null', () => {
    expect(reelFrequencyDays('daily')).toBeNull();
    expect(reelFrequencyDays('thrice-weekly')).toEqual([1, 3, 5]);
    expect(reelFrequencyDays('weekly')).toEqual([1]);
  });

  it('keeps the schedule it always had when none was chosen', () => {
    expect(reelFrequencyDays(undefined)).toEqual([1, 3, 5]);
  });
});

describe('a reel that changes a channel\'s idea', () => {
  it('names the topic it replaces, and an ordinary reel review names none', () => {
    expect(replacedTopicOf({ kind: 'reel-approval', sourceUrl: 'u', replaceTopic: { key: 'gelee', label: 'GeleeMagic' } })).toEqual({ key: 'gelee', label: 'GeleeMagic' });
    expect(replacedTopicOf({ kind: 'reel-approval', sourceUrl: 'u' })).toBeNull();
    expect(replacedTopicOf({ kind: 'reel-approval', sourceUrl: 'u', replaceTopic: { key: '', label: 'x' } })).toBeNull();
    expect(replacedTopicOf({ kind: 'other', replaceTopic: { key: 'gelee', label: 'x' } })).toBeNull();
  });
});
