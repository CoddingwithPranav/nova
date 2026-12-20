'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Loader2, Smartphone, Zap } from 'lucide-react';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { useToast } from '@/components/ui/toast';

/**
 * "Automate it" (docs/ideas-studio.md, Automation): the topic's own workflow
 * from the topic-video template — next unused idea → two Omni scenes →
 * stitched → a review on the phone — run daily at the time chosen here.
 */
export function AutomateDialog({ topic, onClose }: { topic: { key: string; label: string; index: number; automated: boolean } | null; onClose: () => void }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [time, setTime] = useState('08:00');
  const [done, setDone] = useState<string | null>(null);
  useEffect(() => {
    if (!topic) return;
    setDone(null);
    // The server's own stagger, shown so the operator sees what they get.
    setTime(`${String(6 + (topic.index % 16)).padStart(2, '0')}:00`);
  }, [topic]);
  const run = useMutation({
    mutationFn: () => {
      const [hour, minute] = time.split(':').map(Number);
      return api.ideas.automate(topic!.key, { hour: hour ?? 8, minute: minute ?? 0 });
    },
    onSuccess: (result) => {
      setDone(result.workflowId);
      void queryClient.invalidateQueries({ queryKey: ['ideas'] });
      toast.success(result.existing ? `“${topic!.label}” was already automated` : `“${topic!.label}” now makes a video every day`);
    },
    onError: (error: Error) => toast.error(error.message),
  });
  const stop = useMutation({
    mutationFn: () => api.ideas.stopAutomating(topic!.key),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['ideas'] });
      toast.success(`“${topic!.label}” stopped — the workflow is kept`);
      onClose();
    },
    onError: (error: Error) => toast.error(error.message),
  });
  if (!topic) return null;
  return (
    <Modal open onClose={onClose} size="sm" title={`Automate “${topic.label}”`} subtitle="A video a day from this topic's ideas, sent to your phone.">
      <div className="space-y-3 p-4">
        <ol className="list-decimal space-y-1 pl-4 text-xs text-text-dim">
          <li>Takes the topic's next unused idea (never an example) and marks it Used.</li>
          <li>Renders two continuous 10-second Omni scenes at 720p, 9:16, and stitches them (~20 s).</li>
          <li>Writes the title, description and caption.</li>
          <li>
            Sends it to the phone's <b className="text-text">Review</b> tab under “{topic.label}” — share it to YouTube or Facebook from there. Nothing is posted by the lab.
          </li>
        </ol>
        {done ? (
          <div className="space-y-2 rounded-2xl border border-signal-dim bg-signal/5 p-3 text-xs text-text">
            <p className="flex items-center gap-1.5">
              <Smartphone className="h-3.5 w-3.5 text-signal" /> Automated. The workflow runs daily; press <b>Run now</b> in it to make the first video today.
            </p>
            <Link href={`/automation/${done}`} className="inline-flex items-center gap-1 rounded-full border border-signal-dim px-2.5 py-1 text-[11px] text-signal hover:bg-signal/10">
              Open the workflow
            </Link>
          </div>
        ) : (
          <label className="flex items-center gap-2 text-xs text-text-dim">
            Every day at
            <input type="time" value={time} onChange={(e) => setTime(e.target.value)} className="rounded-xl border border-line-bright/50 bg-ink px-2 py-1 text-xs text-text" />
            <span className="text-text-faint">(the Ideas time zone)</span>
          </label>
        )}
        <div className="flex justify-end gap-2">
          {topic.automated && !done ? (
            <Button variant="ghost" disabled={stop.isPending} onClick={() => stop.mutate()}>
              Stop automating
            </Button>
          ) : null}
          <Button onClick={onClose}>{done ? 'Close' : 'Cancel'}</Button>
          {!done ? (
            <Button variant="primary" icon={run.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Zap className="h-3.5 w-3.5" />} disabled={run.isPending} onClick={() => run.mutate()}>
              {topic.automated ? 'Open / turn back on' : 'Automate it'}
            </Button>
          ) : null}
        </div>
      </div>
    </Modal>
  );
}
