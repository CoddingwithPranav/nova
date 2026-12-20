'use client';

import { useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Film, ImageIcon, Loader2, Music2, Paperclip, Plus, Upload, X } from 'lucide-react';
import type { ArtifactListItem, ContentIdea, IdeaMedia } from '@homelab/shared';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { useToast } from '@/components/ui/toast';
import { AssetPicker } from '@/components/fields/asset-picker';

/**
 * "New idea": a title, a prompt, and media from Files or the computer — the
 * operator's own idea, saved at once under a topic. The files are kept.
 */
export function NewIdeaDialog({
  open,
  onClose,
  niches,
  defaultNiche,
  onCreated,
  asExample = false,
}: {
  open: boolean;
  onClose: () => void;
  niches: { key: string; label: string }[];
  defaultNiche: string;
  onCreated?: (idea: ContentIdea) => void;
  /** Opened as "Add example" from a topic: the checkbox starts ticked. */
  asExample?: boolean;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [nicheKey, setNicheKey] = useState(defaultNiche);
  const [title, setTitle] = useState('');
  const [prompt, setPrompt] = useState('');
  const [media, setMedia] = useState<IdeaMedia[]>([]);
  const [example, setExample] = useState(asExample);
  const [picking, setPicking] = useState(false);
  const [uploading, setUploading] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (open) {
      setNicheKey(defaultNiche);
      setExample(asExample);
    }
  }, [open, defaultNiche, asExample]);
  const reset = () => {
    setTitle('');
    setPrompt('');
    setMedia([]);
  };
  const addMedia = (item: IdeaMedia) => setMedia((list) => (list.some((m) => m.artifactId === item.artifactId) || list.length >= 12 ? list : [...list, item]));
  const fromArtifact = (a: Pick<ArtifactListItem, 'id' | 'kind' | 'filename'>) => {
    if (a.kind !== 'IMAGE' && a.kind !== 'VIDEO' && a.kind !== 'AUDIO') {
      toast.error(`${a.filename} is not a picture, clip or sound`);
      return;
    }
    addMedia({ artifactId: a.id, kind: a.kind, filename: a.filename });
  };
  const upload = async (files: File[]) => {
    for (const [i, file] of files.entries()) {
      try {
        setUploading(`Uploading ${i + 1}/${files.length}…`);
        const created = await api.artifacts.upload(file, (p) => setUploading(`Uploading ${i + 1}/${files.length} · ${p}%`));
        fromArtifact(created);
      } catch (error) {
        toast.error(`${file.name}: ${(error as Error).message}`);
      }
    }
    setUploading(null);
  };
  const create = useMutation({
    mutationFn: () => api.ideas.create({ nicheKey, title: title.trim(), hook: '', story: '', videoPrompt: prompt.trim(), mediaIds: media.map((m) => m.artifactId), example }),
    onSuccess: (idea) => {
      void queryClient.invalidateQueries({ queryKey: ['ideas'] });
      onCreated?.(idea);
      reset();
      onClose();
      toast.success(example ? 'Example saved — research follows it from the next run' : 'Idea saved');
    },
    onError: (error: Error) => toast.error(error.message),
  });
  const ready = title.trim().length >= 3 && !uploading;
  return (
    <Modal open={open} onClose={onClose} title={asExample ? 'New example idea' : 'New idea'} subtitle={asExample ? "An idea of the kind you want — this topic's research follows it." : 'A title, what you want made, and anything to go with it.'}>
      <form
        className="space-y-4 p-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (ready) create.mutate();
        }}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes('Files')) e.preventDefault();
        }}
        onDrop={(e) => {
          if (!e.dataTransfer.files.length) return;
          e.preventDefault();
          void upload([...e.dataTransfer.files]);
        }}
      >
        <div className="grid gap-3 sm:grid-cols-[1fr_180px]">
          <label className="block space-y-1">
            <span className="eyebrow">Title</span>
            <input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Grandma's secret mango pickle" maxLength={200} className="w-full rounded-xl border border-line-bright/50 bg-ink px-3 py-2 text-sm text-text outline-none placeholder:text-text-faint focus:border-signal-dim" />
          </label>
          <label className="block space-y-1">
            <span className="eyebrow">Topic</span>
            <select value={nicheKey} onChange={(e) => setNicheKey(e.target.value)} className="w-full rounded-xl border border-line-bright/50 bg-ink px-2 py-2 text-sm text-text">
              {niches.map((n) => (
                <option key={n.key} value={n.key}>
                  {n.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label className="block space-y-1">
          <span className="eyebrow">Prompt</span>
          <textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} rows={5} maxLength={4000} placeholder="What should the video show and say? The look, the story, the ending…" className="w-full resize-y rounded-xl border border-line-bright/50 bg-ink px-3 py-2 text-sm leading-relaxed text-text outline-none placeholder:text-text-faint focus:border-signal-dim" />
          <span className="block text-right text-[10px] text-text-faint">{prompt.length}/4000</span>
        </label>
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <span className="eyebrow flex-1">Media {media.length ? `· ${media.length}` : ''}</span>
            <Button size="sm" icon={<ImageIcon className="h-3 w-3" />} onClick={() => setPicking(true)}>
              From Files
            </Button>
            <Button size="sm" icon={uploading ? <Loader2 className="h-3 w-3 animate-spin" /> : <Upload className="h-3 w-3" />} disabled={!!uploading} onClick={() => fileInput.current?.click()}>
              Upload
            </Button>
            <input
              ref={fileInput}
              type="file"
              multiple
              accept="image/*,video/*,audio/*"
              className="hidden"
              onChange={(e) => {
                const files = [...(e.target.files ?? [])];
                e.target.value = '';
                if (files.length) void upload(files);
              }}
            />
          </div>
          {uploading ? <p className="text-[10px] text-text-dim">{uploading}</p> : null}
          {media.length ? (
            <div className="grid grid-cols-4 gap-2 sm:grid-cols-6">
              {media.map((m) => (
                <div key={m.artifactId} className="group relative aspect-square overflow-hidden rounded-2xl border border-line-bright/50 bg-ink" title={m.filename}>
                  {m.kind === 'IMAGE' ? <img src={api.artifacts.contentUrl(m.artifactId)} alt="" className="h-full w-full object-cover" /> : m.kind === 'VIDEO' ? <img src={api.artifacts.posterUrl(m.artifactId)} alt="" className="h-full w-full object-cover" /> : <Music2 className="m-auto mt-[35%] h-5 w-5 text-text-faint" />}
                  {m.kind === 'VIDEO' ? <Film className="absolute bottom-1 left-1 h-3 w-3 text-text drop-shadow" /> : null}
                  <button type="button" title="Remove" onClick={() => setMedia((list) => list.filter((x) => x.artifactId !== m.artifactId))} className="grid size-6 shrink-0 place-items-center rounded-full absolute top-1 right-1 bg-ink/80 text-text opacity-0 transition-opacity group-hover:opacity-100">
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <button type="button" onClick={() => fileInput.current?.click()} className="flex w-full flex-col items-center gap-1 rounded-full border border-dashed border-line p-5 text-text-faint hover:border-signal-dim hover:text-text-dim">
              <Paperclip className="h-4 w-4" />
              <span className="text-xs">Drop pictures, clips or sounds here — optional</span>
            </button>
          )}
        </div>
        <label className="flex items-start gap-2 rounded-2xl border border-line-bright/50 bg-ink p-2.5">
          <input type="checkbox" checked={example} onChange={(e) => setExample(e.target.checked)} className="mt-0.5 accent-[var(--color-signal)]" />
          <span className="text-xs text-text-dim">
            <b className="text-text">Use as an example for this topic's research.</b> New ideas follow its kind, tone and format — never repeating it. Its title and prompt are what research reads; the media stay with the idea.
          </span>
        </label>
        <div className="flex justify-end gap-2 border-t border-line pt-3">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" icon={create.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />} disabled={create.isPending || !ready}>
            Add idea
          </Button>
        </div>
      </form>
      <AssetPicker open={picking} onClose={() => setPicking(false)} acceptedKinds={['IMAGE', 'VIDEO', 'AUDIO']} title="Add media to the idea" onSelect={(a) => {
        fromArtifact(a);
        setPicking(false);
      }} />
    </Modal>
  );
}
