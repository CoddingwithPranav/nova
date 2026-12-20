import { describe, expect, it } from 'vitest';
import { MODEL_FALLBACKS } from './ask.js';
import { quotaRecoversAt } from './gateway.js';
import { antigravityModels, canonicalModel, DEFAULT_TEXT_MODEL, isRetiredModelReply, SERVED_MODELS } from './models.js';

/**
 * Nova, 2026-10-06: the default and half the ladder were bare aliases
 * (`gemini-flash`, `gemini-pro`) the client library sends verbatim. Google
 * stopped serving them, and every automation failed through six auto-retries
 * while `antigravity-gemini-3.8-flash` answered on the same accounts.
 */
describe('the models the lab asks for', () => {
  const catalogue = new Set(antigravityModels().map((model) => model.id));

  it('is Gemini 3.8 Flash alone — the one model Antigravity still serves (2026-10-31)', () => {
    expect([...catalogue]).toEqual(['antigravity-gemini-3.8-flash']);
    expect(SERVED_MODELS).toEqual([DEFAULT_TEXT_MODEL]);
  });

  it('is a text model that can drive an agent, not an image model', () => {
    expect(antigravityModels().every((model) => model.agentic)).toBe(true);
  });

  it('is still in the client library’s registry, so it can be asked at all', () => {
    expect(catalogue).toContain(DEFAULT_TEXT_MODEL);
  });

  it('has no ladder: every rung was retired or is leaving (2026-10-12, 2026-11-02)', () => {
    expect(MODEL_FALLBACKS).toEqual([]);
  });
});

describe('canonicalModel', () => {
  it('asks every old alias as the one served model', () => {
    for (const alias of ['gemini-flash', 'gemini-flash-lite', 'gemini-pro']) {
      expect(canonicalModel(alias)).toBe(DEFAULT_TEXT_MODEL);
    }
  });

  it('asks a retired or departing model, saved in a graph or a conversation, as the served one', () => {
    for (const gone of [
      'antigravity-gemini-3.7-flash',
      'antigravity-gemini-3.6-flash',
      'antigravity-gemini-3.5-flash',
      'antigravity-gemini-3.1-pro',
      'antigravity-claude-sonnet-4-6-thinking',
      'antigravity-claude-opus-4-6-thinking',
      'antigravity-gpt-oss-120b-medium',
      'antigravity-gemini-3.1-flash-image',
    ]) {
      expect(canonicalModel(gone)).toBe(DEFAULT_TEXT_MODEL);
    }
  });

  it('leaves the served model alone', () => {
    expect(canonicalModel(DEFAULT_TEXT_MODEL)).toBe(DEFAULT_TEXT_MODEL);
  });
});

describe('isRetiredModelReply', () => {
  it('reads the apology Google sends with a 200 (captured 2026-10-07)', () => {
    expect(
      isRetiredModelReply(
        'Gemini 3.5 Flash is no longer available. Please switch to Gemini 3.7 Flash in the latest version of Antigravity.',
      ),
    ).toBe(true);
  });

  it('does not fire on an answer that merely mentions availability', () => {
    expect(isRetiredModelReply('The product is no longer available in stores.')).toBe(false);
  });
});

describe('quotaRecoversAt', () => {
  const NOW = Date.parse('2026-10-07T05:36:00Z');
  /** `fetchQuotaSummary` for account-b, captured 2026-10-07 (descriptions trimmed). */
  const captured = {
    summary: {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'gemini-weekly', window: 'weekly', resetTime: '2026-10-13T16:11:33Z', remainingFraction: 0.9921278 },
            { bucketId: 'gemini-5h', window: '5h', resetTime: '2026-10-07T10:09:09Z', remainingFraction: 0.9899 },
          ],
        },
        {
          displayName: 'Claude and GPT models',
          buckets: [
            { bucketId: '3p-weekly', window: 'weekly', resetTime: '2026-10-10T09:40:20Z', remainingFraction: 0 },
            { bucketId: '3p-5h', window: '5h', resetTime: '2026-10-07T10:35:26Z', disabled: true, remainingFraction: 1 },
          ],
        },
      ],
    },
  };

  it('is null while any group still has room', () => {
    expect(quotaRecoversAt(captured, NOW)).toBeNull();
  });

  it('is the earliest group to reopen once every group is spent', () => {
    const spent = structuredClone(captured);
    spent.summary.groups[0]!.buckets[1]!.remainingFraction = 0;
    expect(quotaRecoversAt(spent, NOW)).toBe(Date.parse('2026-10-07T10:09:09Z'));
  });

  it('reopens a group at its latest spent bucket', () => {
    const spent = structuredClone(captured);
    spent.summary.groups[0]!.buckets[0]!.remainingFraction = 0;
    spent.summary.groups[0]!.buckets[1]!.remainingFraction = 0;
    // Gemini weekly (13 Oct) outlasts Claude's weekly (10 Oct): Claude reopens first.
    expect(quotaRecoversAt(spent, NOW)).toBe(Date.parse('2026-10-10T09:40:20Z'));
  });

  it('is null for a shape it does not recognise', () => {
    expect(quotaRecoversAt({}, NOW)).toBeNull();
  });
});
