import { describe, expect, it, vi } from 'vitest';
import { toolRegistry } from '@homelab/tool-registry';
import { SocialService } from './social.service.js';

/** Editing a channel from the phone: one bare Job of the platform's own profile tool. */

function setup(type: string, job: { toolId: string; status: string; input: Record<string, unknown> } | null = null) {
  const prisma = {
    client: {
      credential: {
        findUnique: vi.fn(async () => ({ id: 'cred-1', type, name: 'GeleeMagic' })),
        update: vi.fn(async () => ({})),
      },
      labSetting: { findUnique: vi.fn(async () => null) },
      job: { findUnique: vi.fn(async () => job) },
    },
  };
  const jobs = {
    create: vi.fn(async (input: { toolId: string; input: unknown }) => {
      // The real schemas: an input the tool would refuse fails here as it would at submit.
      toolRegistry.validateInput(input.toolId, input.input);
      return { id: `job-${input.toolId}` };
    }),
  };
  return { service: new SocialService(prisma as never, jobs as never), prisma, jobs };
}

describe("changing a channel's picture and details", () => {
  it('sends a YouTube change through Studio, name and picture included', async () => {
    const { service, jobs } = setup('youtube-studio');
    const result = await service.applyProfile('cred-1', { name: 'Noodle Cat Diner', description: 'A cat runs a noodle stall.', pictureArtifactId: 'art-1' });
    expect(result).toEqual({ jobId: 'job-apiwrapper.youtube.channel', platform: 'YOUTUBE' });
    expect(jobs.create.mock.calls[0]![0].input).toMatchObject({ account: 'cred-1', operation: 'update', name: 'Noodle Cat Diner', picture: { artifactId: 'art-1' } });
  });

  it("sends a Page's bio and pictures, and refuses a rename the lab cannot make", async () => {
    const { service, jobs } = setup('facebook-studio');
    await service.applyProfile('cred-1', { description: 'A cat runs a noodle stall.', bannerArtifactId: 'art-2' });
    expect(jobs.create.mock.calls[0]![0]).toMatchObject({ toolId: 'apiwrapper.facebook.profile', input: { account: 'cred-1', bio: 'A cat runs a noodle stall.', cover: { artifactId: 'art-2' } } });
    await expect(service.applyProfile('cred-1', { name: 'New name' })).rejects.toThrow(/Meta reviews a rename/);
    await expect(service.applyProfile('cred-1', { description: 'x'.repeat(256) })).rejects.toThrow(/255/);
  });

  it('refuses a channel the lab does not drive through the gateway', async () => {
    const { service } = setup('google-youtube');
    await expect(service.applyProfile('cred-1', { description: 'x' })).rejects.toThrow(/gateway/);
  });

  it('drafts a suggestion as two jobs the tools accept', async () => {
    const { service, jobs } = setup('youtube-studio');
    expect(await service.suggestProfile('cred-1')).toEqual({ textJobId: 'job-antigravity.chat', pictureJobId: 'job-apiwrapper.image' });
    expect(jobs.create).toHaveBeenCalledTimes(2);
  });

  it("renames the lab's row only after the platform took the change", async () => {
    const done = setup('youtube-studio', { toolId: 'apiwrapper.youtube.channel', status: 'COMPLETED', input: { account: 'cred-1', name: 'Noodle Cat Diner' } });
    expect(await done.service.profileSettled('cred-1', 'job-1')).toEqual({ name: 'Noodle Cat Diner' });
    expect(done.prisma.client.credential.update).toHaveBeenCalledWith({ where: { id: 'cred-1' }, data: { name: 'Noodle Cat Diner' } });

    const failed = setup('youtube-studio', { toolId: 'apiwrapper.youtube.channel', status: 'FAILED', input: { account: 'cred-1', name: 'X' } });
    await expect(failed.service.profileSettled('cred-1', 'job-1')).rejects.toThrow(/failed/);
    expect(failed.prisma.client.credential.update).not.toHaveBeenCalled();

    const other = setup('youtube-studio', { toolId: 'apiwrapper.youtube.channel', status: 'COMPLETED', input: { account: 'cred-2', name: 'X' } });
    expect(await other.service.profileSettled('cred-1', 'job-1')).toEqual({ name: null });
  });
});
