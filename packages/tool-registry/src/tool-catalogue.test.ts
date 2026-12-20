import { describe, expect, it } from 'vitest';
import { resolveToolManifest } from '@homelab/tool-sdk';
import { controlsUsed, groupOf, isPhoneTool, PHONE_CONTROLS, unsupportedControls, WORKFLOW_ONLY_TOOLS } from '@homelab/shared';
import { toolRegistry } from './index.js';

/** The phone's Tools tab against the real registry (docs/mobile.md, Tools). */
const manifests = toolRegistry.list().map(resolveToolManifest);
const phone = manifests.filter((m) => isPhoneTool({ ...m, node: { hidden: m.node.hidden } }));
const left = manifests.filter((m) => !phone.includes(m)).map((m) => m.id).sort();

describe('the phone Tools tab', () => {
  it('leaves out every social tool, triggers, the approval gate and the workflow-only ones — and nothing else', () => {
    for (const id of left) {
      const m = manifests.find((x) => x.id === id)!;
      const why = m.social || ['publishing', 'analytics', 'trigger'].includes(m.category) || m.trigger || m.approval || m.node.hidden || id in WORKFLOW_ONLY_TOOLS;
      expect(why, `${id} is left out for no stated reason`).toBeTruthy();
    }
    for (const id of ['youtube.publish', 'facebook.post', 'instagram.publish', 'tiktok.publish', 'youtube.stats', 'youtube.delete', 'youtube.analytics', 'trigger.webhook', 'approval.request', 'ideas.next']) {
      expect(left).toContain(id);
    }
    for (const id of ['antigravity.chat', 'tts.kokoro', 'image.remove-background', 'apiwrapper.flow.text-to-video', 'time.current']) {
      expect(phone.map((m) => m.id)).toContain(id);
    }
  });

  it('gives every phone tool an icon and a section', () => {
    for (const m of phone) {
      expect(m.node.icon, m.id).toBeTruthy();
      expect(groupOf(m.category), m.id).toBeTruthy();
    }
  });

  it('renders every form control the phone tools use', () => {
    expect(unsupportedControls()).toEqual([]);
    for (const m of phone) {
      for (const control of controlsUsed(m.inputSchema as never)) expect(PHONE_CONTROLS, `${m.id} uses ${control}`).toContain(control);
    }
  });
});
