import { describe, expect, it } from 'vitest';
import { buildReviewMessage, describeOutcome } from './message.js';
import { decodeCustomId } from './interaction.js';
import type { Disposition } from './attachments.js';
import type { ApprovalRequestInput } from './provider.js';

const request = (over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput => ({
  approvalId: 'appr-1',
  workflowRunId: 'run-1',
  workflowId: 'wf-1',
  nodeId: 'review',
  title: 'Approve the lofi video',
  instructions: 'Check the loop point and the audio levels.',
  context: { title: 'Rainy window', duration: 1200 },
  files: [],
  expiresAt: null,
  allowedUserIds: [],
  allowedRoleIds: [],
  ...over,
});

const none = new Map<string, Disposition>();

describe('the review message', () => {
  it('offers all four decisions, each bound to this approval', () => {
    const message = buildReviewMessage(request(), none);

    expect(message.buttons.map((b) => b.label)).toEqual([
      'Approve',
      'Reject',
      'Regenerate',
      'Request changes',
    ]);
    for (const button of message.buttons) {
      expect(decodeCustomId(button.customId)?.approvalId).toBe('appr-1');
    }
  });

  it('shows what is being reviewed, so nobody has to open the dashboard', () => {
    // A reviewer who must go and look something up will approve without
    // looking, which defeats the gate.
    const message = buildReviewMessage(request(), none);
    const context = message.fields.find((f) => f.name === 'Context');
    expect(context?.value).toContain('Rainy window');
  });

  it('never renders an object as [object Object]', () => {
    const message = buildReviewMessage(request({ context: { nested: { a: 1 } } }), none);
    expect(JSON.stringify(message)).not.toContain('[object Object]');
  });

  it('passes a string context through without JSON fencing it', () => {
    const message = buildReviewMessage(request({ context: 'Just some text' }), none);
    expect(message.fields.find((f) => f.name === 'Context')?.value).toBe('Just some text');
  });

  it('says who may decide, and says so plainly when it is anyone', () => {
    expect(
      buildReviewMessage(request(), none).fields.find((f) => f.name === 'Who can decide')?.value,
    ).toBe('Anyone in this channel');

    const restricted = buildReviewMessage(
      request({ allowedUserIds: ['1'], allowedRoleIds: ['2'] }),
      none,
    );
    expect(restricted.fields.find((f) => f.name === 'Who can decide')?.value).toBe('<@1> <@&2>');
  });

  it('counts the deadline down in the reader’s own timezone', () => {
    const message = buildReviewMessage(
      request({ expiresAt: new Date('2026-08-29T12:00:00Z') }),
      none,
    );
    // Discord's relative timestamp, rather than a UTC string to convert.
    expect(message.fields.find((f) => f.name === 'Expires')?.value).toMatch(/^<t:\d+:R>$/);
  });

  it('says when something could not be attached', () => {
    const dispositions = new Map<string, Disposition>([
      ['a1', { kind: 'preview', reason: '80 MB is over Discord’s 10 MB limit' }],
    ]);
    expect(buildReviewMessage(request(), dispositions).footnote).toContain('80 MB');
  });

  it('adds no footnote when everything fitted', () => {
    const dispositions = new Map<string, Disposition>([['a1', { kind: 'attach' }]]);
    expect(buildReviewMessage(request(), dispositions).footnote).toBeNull();
  });

  it('truncates rather than letting Discord reject the whole message', () => {
    const message = buildReviewMessage(request({ title: 'x'.repeat(400) }), none);
    expect(message.title.length).toBeLessThanOrEqual(256);
  });
});

describe('the review message — a link to watch', () => {
  const video = (url: string | undefined) => ({
    artifactId: 'a1',
    filename: 'episode.mp4',
    mimeType: 'video/mp4',
    bytes: 80_000_000,
    open: async () => { throw new Error('not opened in this test'); },
    ...(url ? { url } : {}),
  });

  it('adds a Watch field with the signed link, so a phone can play the full file', () => {
    // Discord's attachment cap means the real video often arrives as a 30 s
    // preview. The link is the whole thing, without a sign-in.
    const message = buildReviewMessage(request({ files: [video('https://lab/api/artifacts/a1/shared?exp=1&sig=x')] }), none);
    const watch = message.fields.find((field) => field.name === 'Watch');
    expect(watch?.value).toContain('[episode.mp4](https://lab/api/artifacts/a1/shared?exp=1&sig=x)');
  });

  it('adds no Watch field when no link could be made, rather than a dead one', () => {
    const message = buildReviewMessage(request({ files: [video(undefined)] }), none);
    expect(message.fields.find((field) => field.name === 'Watch')).toBeUndefined();
  });

  it('lists every linked file, one line each', () => {
    const files = [
      video('https://lab/a'),
      { ...video('https://lab/b'), artifactId: 'a2', filename: 'thumb.png', mimeType: 'image/png' },
    ];
    const watch = buildReviewMessage(request({ files }), none).fields.find((field) => field.name === 'Watch');
    expect(watch?.value.split('\n')).toHaveLength(2);
  });
});

describe('describeOutcome', () => {
  it('replaces the buttons with what happened, and who did it', () => {
    // A decided approval still showing live buttons is how the same gate gets
    // clicked twice.
    const line = describeOutcome({
      decision: 'REGENERATE',
      reviewerName: 'pranav',
      feedback: 'Slow the camera.',
    });
    expect(line).toContain('Regenerate');
    expect(line).toContain('pranav');
    expect(line).toContain('Slow the camera.');
  });

  it('reads cleanly with no feedback and no name', () => {
    const line = describeOutcome({ decision: 'APPROVED', reviewerName: null, feedback: '' });
    expect(line).toContain('Approve');
    expect(line).not.toContain('undefined');
    expect(line).not.toContain('by ');
  });
});
