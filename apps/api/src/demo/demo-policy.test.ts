import { describe, expect, it } from 'vitest';
import { demoDecision, normalisePath } from './demo-policy.js';
import { DemoQuota } from './demo-middleware.js';

const allowed = (method: string, url: string, local = false) => demoDecision(method, url, local).allow;

describe('demo route policy', () => {
  it('refuses the gateway completely, reads included, however the path is spelled', () => {
    for (const url of [
      '/gateway/default',
      '/gateway/exporter.py',
      '/gateway/abc/accounts',
      '/gateway/abc/sessions/1/ticket',
      '/GATEWAY/default',
      '//gateway/default',
      '/gateway/default/',
      '/gate%77ay/default',
      '/%67ateway',
      '/gateway?x=1',
    ]) {
      expect(allowed('GET', url), url).toBe(false);
      expect(allowed('POST', url), url).toBe(false);
    }
  });

  it('refuses the other account and key areas', () => {
    for (const url of [
      '/coding-agents/status',
      '/devices',
      '/antigravity/accounts',
      '/antigravity/login',
      '/v1/chat/completions',
      '/mcp/servers',
      '/api-keys',
      '/settings/backups',
      '/system/docker',
      '/api/docs',
      '/workflows/w1/webhooks',
      '/credentials/oauth/redirect-uri',
    ]) {
      expect(allowed('GET', url), url).toBe(false);
    }
  });

  it('refuses account changes and session listing on the shared account', () => {
    for (const url of [
      '/api/auth/change-password',
      '/api/auth/change-email',
      '/api/auth/update-user',
      '/api/auth/delete-user',
      '/api/auth/revoke-sessions',
    ]) {
      expect(allowed('POST', url), url).toBe(false);
    }
    expect(allowed('GET', '/api/auth/list-sessions')).toBe(false);
    expect(allowed('GET', '/api/auth/get-session')).toBe(true);
    expect(allowed('POST', '/api/auth/sign-in/email')).toBe(true);
    expect(allowed('POST', '/api/auth/sign-out')).toBe(true);
  });

  it('allows sign-up only from the host itself', () => {
    expect(allowed('POST', '/api/auth/sign-up/email')).toBe(false);
    expect(allowed('POST', '/api/auth/sign-up/email', true)).toBe(true);
  });

  it('denies mutations by default', () => {
    for (const [method, url] of [
      ['DELETE', '/workflows/w1'],
      ['POST', '/workflows/bulk-delete'],
      ['PUT', '/settings/lab'],
      ['PUT', '/me/preferences'],
      ['POST', '/credentials'],
      ['PATCH', '/credentials/c1'],
      ['POST', '/schedules/s1/run-now'],
      ['POST', '/workflows/w1/schedules'],
      ['POST', '/artifacts/upload'],
      ['POST', '/automation/stop'],
      ['POST', '/system/flow/c1/credits'],
      ['PATCH', '/tools/weather.current'],
      ['POST', '/runs/purge'],
      ['DELETE', '/nova/conversations'],
    ] as const) {
      expect(allowed(method, url), `${method} ${url}`).toBe(false);
    }
  });

  it('allows building and running workflows, with a cost on runs', () => {
    expect(demoDecision('POST', '/workflows')).toEqual({ allow: true });
    expect(demoDecision('PUT', '/workflows/w1')).toEqual({ allow: true });
    expect(demoDecision('POST', '/workflows/w1/run')).toEqual({ allow: true, cost: 'run' });
    expect(demoDecision('POST', '/workflows/w1/nodes/n1/test')).toEqual({ allow: true, cost: 'run' });
    expect(demoDecision('POST', '/nova/conversations/c1/messages')).toEqual({ allow: true, cost: 'chat' });
    expect(allowed('GET', '/runs')).toBe(true);
    expect(allowed('GET', '/credentials')).toBe(true);
  });

  it('rejects path tricks', () => {
    expect(normalisePath('/%E0%A4%A')).toBeNull();
    expect(normalisePath('/workflows/../gateway')).toBeNull();
    expect(allowed('GET', '/workflows/%2e%2e/gateway')).toBe(false);
  });
});

describe('demo quota', () => {
  it('limits one IP per hour and everyone per day', () => {
    const quota = new DemoQuota();
    const t0 = Date.parse('2026-12-20T10:00:00Z');
    for (let i = 0; i < 10; i++) expect(quota.take('chat', '1.1.1.1', t0 + i)).toBeNull();
    expect(quota.take('chat', '1.1.1.1', t0 + 20)).toMatch(/this hour/);
    expect(quota.take('chat', '1.1.1.1', t0 + 61 * 60 * 1000)).toBeNull();
    for (let i = 0; i < 49; i++) quota.take('chat', `2.2.2.${i}`, t0 + 100);
    expect(quota.take('chat', '3.3.3.3', t0 + 200)).toMatch(/today/);
  });
});
