import { describe, expect, it } from 'vitest';
import { createDemoGate, type DemoCounter } from './demo-gate.js';

function memoryCounter(): DemoCounter & { values: Map<string, number> } {
  const values = new Map<string, number>();
  return {
    values,
    async incr(key) {
      const next = (values.get(key) ?? 0) + 1;
      values.set(key, next);
      return next;
    },
    async expire() {
      return 1;
    },
    async claim(key) {
      if (values.has(key)) return false;
      values.set(key, 1);
      return true;
    },
  };
}

describe('demo gate', () => {
  it('does nothing outside demo mode', async () => {
    const gate = createDemoGate(memoryCounter(), {});
    await expect(gate.check('apiwrapper.youtube.upload')).resolves.toBeUndefined();
  });

  it('refuses tools off the allowlist', async () => {
    const gate = createDemoGate(memoryCounter(), { DEMO_MODE: 'true' });
    await expect(gate.check('apiwrapper.youtube.upload')).rejects.toThrow(/switched off/);
    await expect(gate.check('claude.code')).rejects.toThrow(/switched off/);
  });

  it('lets keyless tools through without counting them', async () => {
    const counter = memoryCounter();
    const gate = createDemoGate(counter, { DEMO_MODE: 'true' });
    for (let i = 0; i < 100; i++) await gate.check('weather.current');
    expect(counter.values.size).toBe(0);
  });

  it('caps video generation per UTC day', async () => {
    const gate = createDemoGate(memoryCounter(), { DEMO_MODE: 'true' });
    const day = new Date('2026-12-20T10:00:00Z');
    for (let i = 0; i < 3; i++) await gate.check('apiwrapper.flow.text-to-video', undefined, day);
    await expect(gate.check('apiwrapper.flow.text-to-video', undefined, day)).rejects.toThrow(/daily limit/);
    await expect(
      gate.check('apiwrapper.flow.text-to-video', undefined, new Date('2026-12-21T00:00:01Z')),
    ).resolves.toBeUndefined();
  });

  it('caps AI calls separately from video', async () => {
    const gate = createDemoGate(memoryCounter(), { DEMO_MODE: 'true' });
    const day = new Date('2026-12-20T10:00:00Z');
    for (let i = 0; i < 40; i++) await gate.check('apiwrapper.research', undefined, day);
    await expect(gate.check('antigravity.chat', undefined, day)).rejects.toThrow(/AI calls/);
    await expect(gate.check('apiwrapper.flow.text-to-video', undefined, day)).resolves.toBeUndefined();
  });

  it('counts a job once, however often it is retried', async () => {
    const gate = createDemoGate(memoryCounter(), { DEMO_MODE: 'true' });
    const day = new Date('2026-12-20T10:00:00Z');
    for (let i = 0; i < 100; i++) await gate.check('apiwrapper.research', 'job-1', day);
    for (let i = 0; i < 39; i++) await gate.check('apiwrapper.research', `job-${i + 2}`, day);
    await expect(gate.check('apiwrapper.research', 'job-41', day)).rejects.toThrow(/AI calls/);
    await expect(gate.check('apiwrapper.research', 'job-1', day)).resolves.toBeUndefined();
  });
});
