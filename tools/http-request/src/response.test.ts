import { describe, expect, it } from 'vitest';
import { artifactKindFor, charsetOf, contentTypeOf, filenameFor, shapeOf } from './response.js';

describe('contentTypeOf', () => {
  it('strips parameters and lowercases', () => {
    expect(contentTypeOf({ 'content-type': 'Application/JSON; charset=UTF-8' })).toBe(
      'application/json',
    );
  });

  it('tolerates a capitalised header name', () => {
    expect(contentTypeOf({ 'Content-Type': 'text/plain' })).toBe('text/plain');
  });

  it('is empty when the server declared nothing', () => {
    expect(contentTypeOf({})).toBe('');
  });
});

describe('charsetOf', () => {
  it('reads the charset, defaulting to utf-8', () => {
    expect(charsetOf({ 'content-type': 'text/html; charset=iso-8859-1' })).toBe('iso-8859-1');
    expect(charsetOf({ 'content-type': 'text/html' })).toBe('utf-8');
    expect(charsetOf({ 'content-type': 'text/html; charset="UTF-8"' })).toBe('utf-8');
  });
});

describe('shapeOf', () => {
  it('recognises JSON, including vendor suffixes', () => {
    expect(shapeOf('application/json')).toBe('json');
    expect(shapeOf('application/vnd.api+json')).toBe('json');
    expect(shapeOf('application/problem+json')).toBe('json');
  });

  it('recognises text, including the application/* types that are really text', () => {
    expect(shapeOf('text/plain')).toBe('text');
    expect(shapeOf('text/html')).toBe('text');
    expect(shapeOf('text/csv')).toBe('text');
    expect(shapeOf('application/xml')).toBe('text');
    expect(shapeOf('application/atom+xml')).toBe('text');
    expect(shapeOf('application/javascript')).toBe('text');
    expect(shapeOf('application/x-www-form-urlencoded')).toBe('text');
    expect(shapeOf('application/yaml')).toBe('text');
  });

  it('treats everything else as binary', () => {
    expect(shapeOf('application/pdf')).toBe('binary');
    expect(shapeOf('image/png')).toBe('binary');
    expect(shapeOf('application/zip')).toBe('binary');
    expect(shapeOf('application/octet-stream')).toBe('binary');
    expect(shapeOf('video/mp4')).toBe('binary');
  });

  it('treats an undeclared type as binary', () => {
    // The safe direction. The worst case is an artifact nobody wanted; the
    // other way round truncates bytes into a string and loses them silently.
    expect(shapeOf('')).toBe('binary');
  });
});

describe('artifactKindFor', () => {
  it('maps onto the kinds the Files view knows', () => {
    expect(artifactKindFor('image/png')).toBe('IMAGE');
    expect(artifactKindFor('video/mp4')).toBe('VIDEO');
    expect(artifactKindFor('audio/mpeg')).toBe('AUDIO');
    expect(artifactKindFor('application/json')).toBe('JSON');
    expect(artifactKindFor('text/csv')).toBe('TEXT');
    expect(artifactKindFor('application/pdf')).toBe('OTHER');
  });
});

describe('filenameFor', () => {
  it('prefers the name the server sent', () => {
    expect(
      filenameFor('https://x.test/download', { 'content-disposition': 'attachment; filename="report.pdf"' }, 'application/pdf'),
    ).toBe('report.pdf');
  });

  it('prefers the RFC 5987 form, which carries unicode', () => {
    // The plain `filename=` is ASCII-only and is the server's fallback; the
    // starred form is the real name.
    expect(
      filenameFor(
        'https://x.test/d',
        { 'content-disposition': "attachment; filename=\"report.pdf\"; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf" },
        'application/pdf',
      ),
    ).toBe('résumé.pdf');
  });

  it('falls back to a malformed encoding rather than throwing', () => {
    expect(
      filenameFor('https://x.test/d', { 'content-disposition': "attachment; filename*=UTF-8''%E0%A4%A" }, 'text/plain'),
    ).toBeTruthy();
  });

  it('uses the last path segment when the server sent no name', () => {
    expect(filenameFor('https://x.test/files/report.pdf', {}, 'application/pdf')).toBe('report.pdf');
    expect(filenameFor('https://x.test/a/b/c.png?v=2', {}, 'image/png')).toBe('c.png');
  });

  it('invents a name with the right extension for a path with no file', () => {
    // Otherwise a bucket fills with files called "download" and nothing knows
    // what any of them are.
    expect(filenameFor('https://x.test/', {}, 'application/pdf')).toBe('download.pdf');
    expect(filenameFor('https://x.test/', {}, 'image/jpeg')).toBe('download.jpg');
    expect(filenameFor('https://x.test/', {}, 'application/vnd.foo+zip')).toBe('download.zip');
    expect(filenameFor('https://x.test/', {}, '')).toBe('download');
  });

  it('survives a URL it cannot parse', () => {
    expect(filenameFor('not a url', {}, 'text/plain')).toBe('download.txt');
  });
});
