import { describe, expect, it } from 'vitest';
import { SentenceStream, speakable } from './sentences.js';

describe('SentenceStream', () => {
  it('emits a sentence as soon as it is complete, not when the reply ends', () => {
    const stream = new SentenceStream();
    expect(stream.push('Sure. ')).toEqual(['Sure.']);
    expect(stream.push('I will do that')).toEqual([]);
    expect(stream.push(' now. And then stop. ')).toEqual(['I will do that now.', 'And then stop.']);
  });

  it('splits across a delta that lands mid-sentence', () => {
    const stream = new SentenceStream();
    expect(stream.push('Gene')).toEqual([]);
    expect(stream.push('rating the image')).toEqual([]);
    expect(stream.push('.\n')).toEqual(['Generating the image.']);
  });

  it('treats a newline as a boundary', () => {
    const stream = new SentenceStream();
    expect(stream.push('First line\nsecond line\n')).toEqual(['First line', 'second line']);
  });

  // The reason this class exists: a reply that never ends in punctuation must
  // still be spoken, or the last clause is silently dropped.
  it('speaks a long sentence up to its last clause break rather than waiting for its full stop', () => {
    const stream = new SentenceStream();
    const said = stream.push('The render finished a minute ago, the video is eight seconds long, and it is waiting for you');
    expect(said).toEqual(['The render finished a minute ago, the video is eight seconds long,']);
    expect(stream.flush()).toEqual(['and it is waiting for you']);
  });

  it('leaves a short sentence whole until it ends', () => {
    const stream = new SentenceStream();
    expect(stream.push('It is four, and clear')).toEqual([]);
  });

  it('flushes an unterminated tail', () => {
    const stream = new SentenceStream();
    expect(stream.push('No punctuation here')).toEqual([]);
    expect(stream.flush()).toEqual(['No punctuation here']);
    expect(stream.flush()).toEqual([]);
  });

  it('holds back a fragment too short to speak alone', () => {
    const stream = new SentenceStream();
    // A stray "a. " would be spoken as its own utterance, which is an audible
    // seam rather than a sentence.
    expect(stream.push('a. ')).toEqual([]);
    expect(stream.flush()).toEqual([]);
  });

  it('does not split on a decimal point mid-number', () => {
    const stream = new SentenceStream();
    // No whitespace after the dot, so it is not a boundary.
    expect(stream.push('It costs 3.50 dollars. ')).toEqual(['It costs 3.50 dollars.']);
  });

  it('keeps a closing quote or bracket with its sentence', () => {
    const stream = new SentenceStream();
    expect(stream.push('She said "go." Then left. ')).toEqual(['She said "go."', 'Then left.']);
  });

  describe('Hindi', () => {
    // Devanagari ends a sentence with a danda, which none of the Latin
    // punctuation matches. Without this the whole Hindi reply is one chunk and
    // nothing is spoken until the model has finished writing.
    it('splits on a danda', () => {
      const stream = new SentenceStream();
      expect(stream.push('ठीक है। मैं अभी करती हूँ। ')).toEqual(['ठीक है।', 'मैं अभी करती हूँ।']);
    });

    it('splits on a double danda', () => {
      const stream = new SentenceStream();
      expect(stream.push('यह हो गया॥ ')).toEqual(['यह हो गया॥']);
    });

    it('splits a Hinglish reply on whichever mark comes first', () => {
      const stream = new SentenceStream();
      expect(stream.push('Okay. ठीक है। Done. ')).toEqual(['Okay.', 'ठीक है।', 'Done.']);
    });

    it('does not need whitespace after a danda', () => {
      const stream = new SentenceStream();
      expect(stream.push('एक।दो।')).toEqual(['एक।', 'दो।']);
    });
  });

  describe('settle', () => {
    // A spoken reply's last sentence has nothing after it: it used to wait for
    // the whole turn to end before the phone heard a word of it.
    it('releases a finished last sentence with no space after it', () => {
      const stream = new SentenceStream();
      expect(stream.push('It is ten past eight.')).toEqual([]);
      expect(stream.settle()).toEqual(['It is ten past eight.']);
      expect(stream.pending).toBe('');
    });

    it('holds text that does not end like a sentence', () => {
      const stream = new SentenceStream();
      stream.push('The price is 3');
      expect(stream.settle()).toEqual([]);
      stream.push('.5 dollars');
      expect(stream.settle()).toEqual([]);
      expect(stream.flush()).toEqual(['The price is 3.5 dollars']);
    });

    it('accepts a closing quote and a danda', () => {
      const quoted = new SentenceStream();
      quoted.push('She said "done."');
      expect(quoted.settle()).toEqual(['She said "done."']);
      const hindi = new SentenceStream();
      hindi.push('ठीक है');
      expect(hindi.settle()).toEqual([]);
    });
  });

  describe('opening mode', () => {
    it('speaks the first clause as soon as its comma streams in', () => {
      const stream = new SentenceStream({ opening: true });
      expect(stream.push('The render finished a minute ago')).toEqual([]);
      expect(stream.push(', and the video is')).toEqual(['The render finished a minute ago,']);
      expect(stream.push(' waiting for you. ')).toEqual(['and the video is waiting for you.']);
    });

    it('only splits the first sentence', () => {
      const stream = new SentenceStream({ opening: true });
      expect(stream.push('Done. ')).toEqual(['Done.']);
      expect(stream.push('The render finished a minute ago, and it is waiting')).toEqual([]);
    });

    it('leaves a short first sentence whole', () => {
      const stream = new SentenceStream({ opening: true });
      expect(stream.push('Sure, I can do that. ')).toEqual(['Sure, I can do that.']);
    });

    it('opens again after a reset', () => {
      const stream = new SentenceStream({ opening: true });
      stream.push('Done. ');
      stream.reset();
      expect(stream.push('The render finished a minute ago, and')).toEqual(['The render finished a minute ago,']);
    });
  });

  describe('reset', () => {
    it('drops what was buffered, because barge-in means it is never spoken', () => {
      const stream = new SentenceStream();
      stream.push('Half a sentence');
      stream.reset();
      expect(stream.pending).toBe('');
      expect(stream.flush()).toEqual([]);
    });
  });
});

describe('speakable', () => {
  it('strips markdown that would be read aloud as punctuation', () => {
    expect(speakable('**bold** and *italic* and `code`')).toBe('bold and italic and code');
  });

  it('replaces a fenced block rather than reading it', () => {
    expect(speakable('Run this:\n```\nrm -rf /\n```\nokay')).toBe('Run this: code block okay');
  });

  it('keeps a link label and drops its target', () => {
    expect(speakable('see [the docs](https://example.com/x)')).toBe('see the docs');
  });

  it('strips heading and bullet markers', () => {
    expect(speakable('## Title\n- one\n- two')).toBe('Title one two');
  });

  it('leaves Devanagari untouched', () => {
    expect(speakable('**ठीक है।** देखिए')).toBe('ठीक है। देखिए');
  });
});
