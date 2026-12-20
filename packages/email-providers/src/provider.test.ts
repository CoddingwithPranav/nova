import { describe, expect, it } from 'vitest';
import {
  emailProvider,
  EMAIL_PROVIDERS,
  formatAddress,
  looksLikeAddress,
  parseAddressList,
} from './index.js';

describe('parseAddressList', () => {
  it('parses a bare address', () => {
    expect(parseAddressList('a@b.test')).toEqual([{ address: 'a@b.test' }]);
  });

  it('parses the named form', () => {
    expect(parseAddressList('Alice Smith <alice@b.test>')).toEqual([
      { address: 'alice@b.test', name: 'Alice Smith' },
    ]);
  });

  it('strips quotes people paste in from a mail client', () => {
    expect(parseAddressList('"Alice Smith" <alice@b.test>')).toEqual([
      { address: 'alice@b.test', name: 'Alice Smith' },
    ]);
  });

  it('splits a comma-separated list and trims whitespace', () => {
    expect(parseAddressList(' a@x.test ,  Bob <b@x.test> , ')).toEqual([
      { address: 'a@x.test' },
      { address: 'b@x.test', name: 'Bob' },
    ]);
  });

  it('is empty for empty input', () => {
    expect(parseAddressList('')).toEqual([]);
    expect(parseAddressList('   ,  , ')).toEqual([]);
  });

  it('omits the name key entirely when there is no name', () => {
    // `{ name: undefined }` would serialise into the provider payload and some
    // APIs reject an explicit null display name.
    expect('name' in parseAddressList('a@b.test')[0]!).toBe(false);
  });
});

describe('looksLikeAddress', () => {
  it('accepts ordinary addresses, including plus tags and subdomains', () => {
    for (const address of ['a@b.test', 'first.last+tag@mail.example.co.uk', 'x_y@sub.b.test']) {
      expect(looksLikeAddress(address)).toBe(true);
    }
  });

  it('rejects the mistakes worth catching', () => {
    // Deliberately loose otherwise: strict email validation is wrong more
    // often than it is right, and the receiving server is the real authority.
    for (const bad of ['not-an-address', 'missing@domain', 'a b@c.test', '@b.test', 'a@', '']) {
      expect(looksLikeAddress(bad)).toBe(false);
    }
  });
});

describe('formatAddress', () => {
  it('renders both forms', () => {
    expect(formatAddress({ address: 'a@b.test' })).toBe('a@b.test');
    expect(formatAddress({ address: 'a@b.test', name: 'Alice' })).toBe('Alice <a@b.test>');
  });
});

describe('the provider registry', () => {
  it('resolves each provider and nothing else', () => {
    expect(emailProvider('smtp')?.label).toBe('Email (SMTP)');
    expect(emailProvider('maileroo')?.label).toBe('Maileroo');
    expect(emailProvider('nope')).toBeUndefined();
  });

  it('declares whether each buffers attachments, and a matching ceiling', () => {
    // The two facts the node needs to decide between streaming and buffering.
    const smtp = emailProvider('smtp')!;
    const maileroo = emailProvider('maileroo')!;

    expect(smtp.buffersAttachments).toBe(false);
    expect(maileroo.buffersAttachments).toBe(true);
    // A provider that holds the whole message in memory, base64-inflated by a
    // third, must allow less than one that streams.
    expect(maileroo.maxAttachmentBytes).toBeLessThan(smtp.maxAttachmentBytes);
  });

  it('gives every provider a distinct id', () => {
    const ids = EMAIL_PROVIDERS.map((provider) => provider.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
