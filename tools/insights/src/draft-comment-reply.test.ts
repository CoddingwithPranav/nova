import { describe, expect, it } from 'vitest';
import { parseDraft } from './draft-comment-reply.js';

describe('parseDraft', () => {
  it('parses a draft decision', () => {
    const reply = JSON.stringify({
      decision: 'draft',
      reason: 'A genuine question worth answering',
      commentId: 'c1',
      commentText: 'What camera do you use?',
      author: 'viewer123',
      draftReply: 'Good eye — it\'s all shot on a phone, actually!',
    });
    expect(parseDraft(reply)).toEqual({
      decision: 'draft',
      reason: 'A genuine question worth answering',
      commentId: 'c1',
      commentText: 'What camera do you use?',
      author: 'viewer123',
      draftReply: "Good eye — it's all shot on a phone, actually!",
    });
  });

  it('parses a skip decision, blanking the comment fields regardless of what the model sent', () => {
    const reply = JSON.stringify({ decision: 'skip', reason: 'Nothing worth replying to', commentId: 'should-be-ignored', draftReply: 'should-be-ignored' });
    const parsed = parseDraft(reply);
    expect(parsed?.decision).toBe('skip');
    expect(parsed?.commentId).toBe('');
    expect(parsed?.draftReply).toBe('');
  });

  it('is null without a parsable decision', () => {
    expect(parseDraft('I cannot help with that.')).toBeNull();
  });

  it('is null for "draft" with no commentId or draftReply', () => {
    expect(parseDraft(JSON.stringify({ decision: 'draft', reason: 'x' }))).toBeNull();
  });

  it('defaults an unrecognised decision to skip', () => {
    expect(parseDraft(JSON.stringify({ decision: 'maybe', reason: 'x' }))?.decision).toBe('skip');
  });
});
