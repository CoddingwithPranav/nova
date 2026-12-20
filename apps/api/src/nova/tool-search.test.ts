import { describe, expect, it } from 'vitest';
import { toolRegistry } from '@homelab/tool-registry';
import { QUICK_TOOLS_PROMPT, SPOKEN_PROMPT, SYSTEM_PROMPT } from './prompt.js';
import { QUICK_TOOLS } from './toolbox.js';
import { queryTerms, rankTools } from './tool-search.js';

const tools = toolRegistry.list().map((tool) => toolRegistry.manifest(tool.id));
const ids = (query: string, top = 30) => rankTools(tools, query).slice(0, top).map((tool) => tool.id);

describe('find_tools ranking', () => {
  it('ignores the filler words that used to match every tool', () => {
    expect(queryTerms('make a picture for me')).toEqual([['picture', 'image']]);
  });

  it('finds the tools registered last, not only those whose names sort first', () => {
    expect(ids('make a picture')).toContain('image.generate');
    expect(ids('remove the background from a picture')[0]).toBe('image.remove-background');
    expect(ids('speech to text', 5)).toEqual(expect.arrayContaining(['stt.local', 'stt.transcribe']));
    expect(ids('text to speech', 6)).toEqual(expect.arrayContaining(['tts.piper', 'tts.kokoro', 'tts.gemini']));
  });

  it('lists everything for a query of filler alone', () => {
    expect(rankTools(tools, 'the a to')).toHaveLength(tools.length);
  });
});

describe('the tool ids Nova is told about', () => {
  const known = new Set(tools.map((tool) => tool.id));

  it('are all registered', () => {
    for (const id of QUICK_TOOLS) expect(known, id).toContain(id);
    // Bold `**a.b**` in the prompt names a tool; `web.search` sat there for weeks.
    const named = [...`${SYSTEM_PROMPT}\n${SPOKEN_PROMPT}\n${QUICK_TOOLS_PROMPT}`.matchAll(/\*\*([a-z]+\.[a-z][a-z.-]*)\*\*/g)].map((m) => m[1]!);
    expect(named.length).toBeGreaterThan(0);
    for (const id of named) expect(known, id).toContain(id);
  });
});
