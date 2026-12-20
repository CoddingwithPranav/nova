import { expect, test } from 'vitest';
import { Channel } from './channel.js';

async function take<T>(channel: Channel<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const value of channel.drain()) out.push(value);
  return out;
}

test('values pushed before draining are all delivered, in order', async () => {
  const channel = new Channel<number>();
  channel.push(1);
  channel.push(2);
  channel.close();

  expect(await take(channel)).toEqual([1, 2]);
});

test('a reader waiting on an empty channel wakes when a value arrives', async () => {
  const channel = new Channel<string>();
  const reading = take(channel);

  await Promise.resolve();
  channel.push('late');
  channel.close();

  expect(await reading).toEqual(['late']);
});

test('closing an empty channel ends the stream rather than hanging', async () => {
  const channel = new Channel<string>();
  const reading = take(channel);

  await Promise.resolve();
  channel.close();

  expect(await reading).toEqual([]);
});

test('a failure still delivers what was already queued', async () => {
  const channel = new Channel<string>();
  channel.push('one');
  channel.push('two');
  channel.fail(new Error('upstream died'));

  const out: string[] = [];
  await expect(async () => {
    for await (const value of channel.drain()) out.push(value);
  }).rejects.toThrow('upstream died');

  // The two events that explain the failure are not thrown away with it.
  expect(out).toEqual(['one', 'two']);
});

test('a failure with nothing queued throws immediately', async () => {
  const channel = new Channel<string>();
  const reading = take(channel);

  await Promise.resolve();
  channel.fail(new Error('nope'));

  await expect(reading).rejects.toThrow('nope');
});

test('pushing after close is ignored rather than throwing', async () => {
  const channel = new Channel<number>();
  channel.close();
  channel.push(99);

  expect(await take(channel)).toEqual([]);
});

test('two sources interleave into one stream', async () => {
  const channel = new Channel<string>();

  void (async () => {
    channel.push('loop:1');
    await Promise.resolve();
    channel.push('confirm');
    await Promise.resolve();
    channel.push('loop:2');
    channel.close();
  })();

  expect(await take(channel)).toEqual(['loop:1', 'confirm', 'loop:2']);
});
