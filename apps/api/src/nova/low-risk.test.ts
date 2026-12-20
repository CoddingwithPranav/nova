import { describe, expect, it } from 'vitest';
import { toolRegistry } from '@homelab/tool-registry';
import { isLowRiskCall, isLowRiskTool } from './low-risk.js';

const manifestOf = (id: string) => {
  try {
    return toolRegistry.manifest(id);
  } catch {
    return null;
  }
};
const low = (id: string, args?: unknown) => isLowRiskTool(manifestOf(id)!, args);

describe('harmless tools', () => {
  it('runs the everyday reads and local tools without asking', () => {
    for (const id of ['time.current', 'weather.current', 'location.current', 'search.web', 'web.reader', 'antigravity.chat', 'visual.html', 'image.remove-background', 'tts.piper', 'stt.local']) {
      expect(low(id), id).toBe(true);
    }
  });

  it('asks before anything that publishes, sends, spends a scarce pool or fetches what the model chose', () => {
    for (const id of ['youtube.publish', 'facebook.delete', 'email.smtp', 'apiwrapper.image', 'apiwrapper.flow.text-to-video', 'kaggle.video', 'http.request', 'browser.screenshot', 'youtube.research', 'tts.gemini', 'approval.request', 'trigger.webhook']) {
      expect(low(id), id).toBe(false);
    }
  });

  it('asks when a free model call is told it may pay', () => {
    expect(low('ai.gemini')).toBe(true);
    expect(low('ai.gemini', { allowPaid: true })).toBe(false);
  });
});

describe('harmless calls', () => {
  it('lets one harmless tool through, and a new graph only of harmless tools', () => {
    expect(isLowRiskCall('run_tool', { toolId: 'weather.current', input: {} }, manifestOf)).toBe(true);
    expect(isLowRiskCall('run_workflow', { nodes: [{ toolId: 'weather.current' }, { toolId: 'antigravity.chat' }] }, manifestOf)).toBe(true);
  });

  it('asks for a graph with one sensitive node, a saved automation, a retry, or an unknown tool', () => {
    expect(isLowRiskCall('run_workflow', { nodes: [{ toolId: 'weather.current' }, { toolId: 'youtube.publish' }] }, manifestOf)).toBe(false);
    expect(isLowRiskCall('run_workflow', { workflowId: 'w1' }, manifestOf)).toBe(false);
    expect(isLowRiskCall('retry_run', { runId: 'r1' }, manifestOf)).toBe(false);
    expect(isLowRiskCall('run_tool', { toolId: 'made.up' }, manifestOf)).toBe(false);
  });
});
