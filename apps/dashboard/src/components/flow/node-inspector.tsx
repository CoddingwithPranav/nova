'use client';

import { useMemo } from 'react';
import Link from 'next/link';
import clsx from 'clsx';
import {
  FieldControl,
  controlFor,
  defaultFor,
  humanize,
  isFieldVisible,
  visibleFields,
  type JsonSchemaProperty,
} from '../fields';
import { Copy, FastForward, ListTree, Play, Trash2 } from 'lucide-react';
import type { NodeInputBinding, ToolDto, WorkflowNode } from '@homelab/shared';
import { resolveNodeBrand } from '@homelab/shared';
import { NodePlate } from './icon';
import { accentFor } from './node-styles';
import { describePath } from '@homelab/workflow-engine';
import { DriftWarning } from './bottom-dock';
import { ResizeHandle } from '../ui/resize-handle';
import { useResizablePanel } from '../ui/use-resizable-panel';

/**
 * Configuration for the selected node.
 *
 * Every field, its type, its help text and its bounds come from the tool's own
 * JSON Schema — the same schema that generates the manual run form and that the
 * worker validates against. There is no per-tool config UI to keep in step.
 *
 * Each field can instead be *bound* to an upstream node's output. The choices
 * offered are computed from the upstream tools' output schemas, so a binding
 * can only ever name a path the source actually produces (ADR 0007).
 */

interface JsonSchema {
  properties?: Record<string, JsonSchemaProperty>;
  required?: string[];
}

export interface UpstreamOption {
  nodeId: string;
  label: string;
  paths: string[];
}

export function NodeInspector({
  node,
  tool,
  upstream,
  problems,
  onChange,
  onDelete,
  onDuplicate,
  onTestNode,
  onRunBranch,
  testing,
  onInspect,
  fingerprints,
}: {
  node: WorkflowNode;
  tool: ToolDto | undefined;
  upstream: UpstreamOption[];
  problems: string[];
  onChange: (next: WorkflowNode) => void;
  onDelete: () => void;
  onDuplicate: () => void;
  onTestNode: () => void;
  onRunBranch: () => void;
  testing: boolean;
  /** Opens the output dock on an upstream node, targeting this field. */
  onInspect?: (nodeId: string, field: string) => void;
  /**
   * Current shape hash per upstream node, when one is known.
   *
   * Compared against a binding's saved `sampleFingerprint` to notice that the
   * upstream output changed shape. A warning only — the path may well still
   * resolve, and blocking a save over it would be wrong.
   */
  fingerprints?: Readonly<Record<string, string | null>>;
}) {
  const schema = (tool?.inputSchema ?? {}) as JsonSchema;
  const fields = useMemo(() => Object.entries(schema.properties ?? {}), [schema.properties]);
  const required = useMemo(() => new Set(schema.required ?? []), [schema.required]);

  /**
   * What another field of this node currently holds, for the two things that
   * need to read across fields: a `showWhen` condition, and a dropdown whose
   * contents depend on the credential chosen above it.
   *
   * A field bound from an upstream node has no value until the workflow runs,
   * so it reads as `undefined` — which both consumers treat as "cannot know",
   * and neither treats as "empty".
   */
  const siblingValue = (field: string): unknown => {
    const binding = node.inputs[field];
    return binding?.kind === 'literal' ? binding.value : undefined;
  };

  const setInput = (field: string, binding: NodeInputBinding | undefined): void => {
    const inputs = { ...node.inputs };
    if (binding) inputs[field] = binding;
    else delete inputs[field];

    // Changing one field can hide another — a model that does not take a
    // guidance scale, say. The hidden field's value would still be in the
    // saved graph and still be sent, and a tool that refuses a parameter it
    // cannot honour would fail every run on a control no longer on screen.
    // Dropping it here is the graph's equivalent of what the run form does at
    // submit.
    const literal = (name: string): unknown =>
      inputs[name]?.kind === 'literal' ? inputs[name].value : undefined;
    for (const [name, property] of fields) {
      if (name !== field && inputs[name] && !isFieldVisible(property, literal)) delete inputs[name];
    }

    onChange({ ...node, inputs });
  };

  const panel = useResizablePanel({
    storageKey: 'inspector',
    direction: 'horizontal',
    // The handle is on this panel's left edge, so dragging right shrinks it.
    edge: 'start',
    defaultSize: 300,
    minSize: 240,
    maxSize: 640,
  });

  return (
    <>
      <ResizeHandle panel={panel} direction="horizontal" />
      <aside
        ref={panel.panelRef as React.RefCallback<HTMLElement>}
        // Width comes from the CSS variable the hook writes during a drag, so
        // resizing reflows this one box and never re-renders React.
        style={{ width: `var(--panel-size, 300px)` }}
        className="flex shrink-0 flex-col border-l border-line bg-panel"
      >
        <header className="border-b border-line px-3 py-2.5">
          <div className="flex items-start gap-2">
            <NodePlate
              brand={tool ? resolveNodeBrand(tool.node, node.inputs) : null}
              icon={tool?.node.icon ?? 'Box'}
              size={26}
              accent={accentFor(tool?.category ?? '')}
            />
            <input
              value={node.label ?? tool?.name ?? node.toolId}
              onChange={(event) => onChange({ ...node, label: event.target.value })}
              aria-label="Node label"
              className="min-w-0 flex-1 rounded border border-transparent bg-transparent px-1 py-0.5 font-display text-sm font-medium text-text hover:border-line focus:border-signal focus:outline-none"
            />
          </div>
          <div className="eyebrow mt-1">
            {node.toolId}
            {tool ? ` · v${tool.version}` : ''}
          </div>
          {tool ? <p className="mt-1.5 text-xs text-text-dim">{tool.description}</p> : null}
        </header>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3">
          {problems.length > 0 ? (
            <ul className="space-y-1 rounded border border-state-failed/30 bg-state-failed/5 px-2.5 py-2">
              {problems.map((problem) => (
                <li key={problem} className="text-[11px] text-state-failed">
                  {problem}
                </li>
              ))}
            </ul>
          ) : null}

          {!tool ? (
            <p className="text-xs text-state-failed">
              This tool is not registered in this lab, so the node cannot be configured or run.
            </p>
          ) : null}

          {visibleFields(fields, siblingValue).map(([field, property]) => (
            <InputField
              key={field}
              field={field}
              property={property}
              required={required.has(field)}
              binding={node.inputs[field]}
              upstream={upstream}
              siblingValue={siblingValue}
              onChange={(binding) => setInput(field, binding)}
              onInspect={onInspect}
              fingerprints={fingerprints}
            />
          ))}

          {tool && fields.length === 0 ? (
            <p className="text-xs text-text-faint">This tool takes no configuration.</p>
          ) : null}

          {tool ? <ResourceNote tool={tool} /> : null}

          {tool?.social?.role === 'publish' ? (
            // A publisher's timing is Settings → Publishing's alone (ADR 0026):
            // a delay here would be a second source that disagrees with it.
            <div className="border-t border-line pt-3">
              <span className="text-[11px] text-text-dim">When this posts</span>
              <span className="mt-1 block text-[11px] text-text-faint">
                The order, the gap between posts and each account&apos;s daily limit come from{' '}
                <Link href="/settings?tab=publishing" className="text-signal hover:underline">
                  Settings → Publishing
                </Link>
                . An account already at its limit is skipped for the run, and the node says so.
                {node.startDelayMinutes ? ` The ${node.startDelayMinutes}-minute hold saved on this node is ignored.` : ''}
              </span>
            </div>
          ) : tool ? (
            <label className="block border-t border-line pt-3">
              <span className="text-[11px] text-text-dim">Hold before starting</span>
              <span className="mt-1 flex items-center gap-2">
                <input
                  type="number"
                  min={0}
                  max={1440}
                  step={5}
                  value={node.startDelayMinutes ?? 0}
                  onChange={(event) => {
                    const minutes = Math.max(0, Math.min(1440, Math.round(Number(event.target.value) || 0)));
                    const next = { ...node };
                    if (minutes > 0) next.startDelayMinutes = minutes;
                    else delete next.startDelayMinutes;
                    onChange(next);
                  }}
                  aria-label="Minutes to hold this node after its inputs are ready"
                  className="w-20 rounded-xl border border-line-bright/50 bg-ink px-2 py-1 text-xs text-text focus:border-signal focus:outline-none"
                />
                <span className="text-[11px] text-text-faint">minutes after its inputs are ready</span>
              </span>
              <span className="mt-1 block text-[11px] text-text-faint">
                The node waits in the queue, not on a worker.
              </span>
            </label>
          ) : null}
        </div>

        <footer className="flex items-center gap-1.5 border-t border-line p-2">
          <button
            type="button"
            onClick={onTestNode}
            disabled={testing || !tool}
            className="flex flex-1 items-center justify-center gap-1.5 rounded bg-signal px-2 py-1.5 text-[11px] font-medium text-ink transition-opacity hover:opacity-90 disabled:opacity-40"
          >
            <Play size={12} strokeWidth={2} />
            {testing ? 'Running…' : 'Test node'}
          </button>
          {/* The other act, kept distinct rather than sharing the button they
              used to share: this saves the workflow and runs the node's whole
              branch as a recorded run (ADR 0017). */}
          <button
            type="button"
            onClick={onRunBranch}
            disabled={testing || !tool}
            aria-label="Run this node and everything it depends on"
            title="Run up to here — saves, then runs this node and its ancestors"
            className="rounded-xl border border-line-bright/50 p-1.5 text-text-dim transition-colors hover:border-signal hover:text-signal disabled:opacity-40"
          >
            <FastForward size={13} strokeWidth={1.75} />
          </button>
          <button
            type="button"
            onClick={onDuplicate}
            aria-label="Duplicate node"
            className="rounded-xl border border-line-bright/50 p-1.5 text-text-dim transition-colors hover:border-signal hover:text-signal"
          >
            <Copy size={13} strokeWidth={1.75} />
          </button>
          <button
            type="button"
            onClick={onDelete}
            aria-label="Delete node"
            className="rounded-xl border border-line-bright/50 p-1.5 text-text-dim transition-colors hover:border-state-failed hover:text-state-failed"
          >
            <Trash2 size={13} strokeWidth={1.75} />
          </button>
        </footer>

        <p className="border-t border-line px-3 py-1.5 text-[11px] text-text-faint">
          Testing runs only this node — nothing upstream, nothing downstream, and the workflow is
          not saved. Fields bound to another node use what it last produced. The double arrow
          saves and runs this node <em>and</em> everything it depends on, as a recorded run.
        </p>
      </aside>
    </>
  );
}

/**
 * One field: a literal editor, or a picker over upstream outputs.
 *
 * The mode switch is explicit rather than inferred from the typed value —
 * guessing whether "{{x}}" means a reference is how template systems become
 * ambiguous about their own syntax.
 */
function InputField({
  siblingValue,
  field,
  property,
  required,
  binding,
  upstream,
  onChange,
  onInspect,
  fingerprints,
}: {
  siblingValue: (field: string) => unknown;
  field: string;
  property: JsonSchemaProperty;
  required: boolean;
  binding: NodeInputBinding | undefined;
  upstream: UpstreamOption[];
  onChange: (binding: NodeInputBinding | undefined) => void;
  onInspect?: (nodeId: string, field: string) => void;
  fingerprints?: Readonly<Record<string, string | null>>;
}) {
  const mode = binding?.kind ?? 'literal';
  const control = controlFor(property);
  // A credential is chosen by a person at design time, never supplied by a
  // running workflow — `validateGraph` rejects a bound credential outright, so
  // offering the toggle would only invite a save that fails.
  const isCredential = control === 'credential';
  const canBind = upstream.length > 0 && !isCredential;
  // A field that takes an array can be assembled from several upstream nodes —
  // FFmpeg's `replaceAudio` wants the video from one and the audio from
  // another, which a single binding cannot express.
  const isList = property.type === 'array';

  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <span className="eyebrow">
          {humanize(field)}
          {required ? <span className="text-state-failed"> *</span> : null}
        </span>
        <div className="flex gap-0.5" role="group" aria-label={`${field} source`}>
          <ModeButton
            active={mode === 'literal'}
            onClick={() => {
              // An optional field has nothing to start at, so switching it to
              // a literal leaves it unset rather than inventing the schema's
              // minimum — the same rule the run form follows.
              const seed = defaultFor(property, required);
              onChange(seed === undefined ? undefined : { kind: 'literal', value: seed });
            }}
          >
            Value
          </ModeButton>
          <ModeButton
            active={mode === 'binding'}
            disabled={!canBind}
            hidden={isCredential}
            title={
              isCredential
                ? 'A credential is always chosen here, never taken from another node'
                : canBind
                  ? undefined
                  : 'Connect an upstream node first'
            }
            onClick={() => {
              const first = upstream[0];
              if (!first) return;
              onChange({
                kind: 'binding',
                fromNode: first.nodeId,
                path: first.paths[0] ?? '',
              });
            }}
          >
            From node
          </ModeButton>
          <ModeButton
            active={mode === 'list'}
            disabled={!canBind}
            hidden={!isList || isCredential}
            title={canBind ? undefined : 'Connect an upstream node first'}
            onClick={() => {
              const first = upstream[0];
              if (!first) return;
              onChange({
                kind: 'list',
                items: [{ kind: 'binding', fromNode: first.nodeId, path: first.paths[0] ?? '' }],
              });
            }}
          >
            From several
          </ModeButton>
        </div>
      </div>

      {mode === 'binding' && binding?.kind === 'binding' ? (
        <BindingPicker
          binding={binding}
          upstream={upstream}
          onChange={onChange}
          field={field}
          onInspect={onInspect}
          fingerprints={fingerprints}
        />
      ) : mode === 'list' && binding?.kind === 'list' ? (
        <ListBindingPicker
          binding={binding}
          upstream={upstream}
          onChange={onChange}
          field={field}
          onInspect={onInspect}
          fingerprints={fingerprints}
        />
      ) : (
        <FieldControl
          property={property}
          required={required}
          value={binding?.kind === 'literal' ? binding.value : undefined}
          onChange={(value) =>
            onChange(value === '' && !required ? undefined : { kind: 'literal', value })
          }
          siblingValue={siblingValue}
        />
      )}

      {property.description ? (
        <span className="mt-1 block text-[11px] text-text-faint">{property.description}</span>
      ) : null}
    </div>
  );
}

function BindingPicker({
  binding,
  upstream,
  onChange,
  field,
  onInspect,
  fingerprints,
}: {
  binding: Extract<NodeInputBinding, { kind: 'binding' }>;
  upstream: UpstreamOption[];
  onChange: (binding: NodeInputBinding) => void;
  field: string;
  onInspect?: (nodeId: string, field: string) => void;
  fingerprints?: Readonly<Record<string, string | null>>;
}) {
  const source = upstream.find((entry) => entry.nodeId === binding.fromNode) ?? upstream[0];

  // Drift: the path was picked from a real run, and that node now returns a
  // different shape. Advisory only — the path may still resolve perfectly well.
  const current = fingerprints?.[binding.fromNode];
  const drifted =
    binding.sampleFingerprint !== undefined &&
    current !== undefined &&
    current !== null &&
    current !== binding.sampleFingerprint;

  return (
    <>
      <div className="mt-1.5 grid grid-cols-2 gap-1.5">
        <select
          value={binding.fromNode}
          onChange={(event) => {
            const next = upstream.find((entry) => entry.nodeId === event.target.value);
            onChange({
              kind: 'binding',
              fromNode: event.target.value,
              path: next?.paths[0] ?? '',
            });
          }}
          aria-label="Source node"
          className="min-w-0 rounded-xl border border-line-bright/50 bg-ink px-2 py-1.5 text-xs text-text focus:border-signal focus:outline-none"
        >
          {upstream.map((entry) => (
            <option key={entry.nodeId} value={entry.nodeId}>
              {entry.label}
            </option>
          ))}
        </select>

        <select
          value={binding.path}
          onChange={(event) => onChange({ ...binding, path: event.target.value })}
          aria-label="Source field"
          className="min-w-0 rounded-xl border border-line-bright/50 bg-ink px-2 py-1.5 text-xs text-signal focus:border-signal focus:outline-none"
        >
          {(source?.paths ?? []).map((path) => (
            <option key={path} value={path}>
              {path}
            </option>
          ))}
          {source && !source.paths.includes(binding.path) ? (
            <option value={binding.path}>{binding.path} (missing)</option>
          ) : null}
        </select>
      </div>

      <div className="mt-1 flex items-center gap-2">
        {/* The path as prose. `files.0.url` is precise and hard to read; this is
          the same thing in the form the brief asked for. */}
        <span className="min-w-0 flex-1 truncate text-[11px] text-text-faint">
          {source?.label ?? binding.fromNode} → {describePath(binding.path)}
        </span>
        {onInspect ? (
          <button
            type="button"
            onClick={() => onInspect(binding.fromNode, field)}
            className="flex shrink-0 items-center gap-1 rounded-xl border border-line-bright/50 px-1.5 py-0.5 text-[10px] text-text-dim hover:border-line-bright hover:text-text"
          >
            <ListTree size={10} strokeWidth={1.75} aria-hidden />
            Pick from output
          </button>
        ) : null}
      </div>

      {drifted && onInspect ? (
        <DriftWarning onReinspect={() => onInspect(binding.fromNode, field)} />
      ) : null}
    </>
  );
}

function ResourceNote({ tool }: { tool: ToolDto }) {
  const parts: string[] = [];
  if (tool.resources.vramMb > 0) parts.push(`${tool.resources.vramMb.toLocaleString()} MB VRAM`);
  if (tool.resources.memoryMb > 0) parts.push(`${tool.resources.memoryMb.toLocaleString()} MB RAM`);
  if (tool.resources.cpuCores > 0) parts.push(`${tool.resources.cpuCores} CPU`);

  return (
    <div className="border-t border-line pt-3">
      <h4 className="eyebrow">Scheduling</h4>
      <dl className="mt-1.5 space-y-0.5 text-[11px] text-text-faint">
        <Row label="Reserves" value={parts.length > 0 ? parts.join(' · ') : 'nothing'} />
        <Row label="Timeout" value={`${Math.round(tool.timeoutMs / 1000)} s`} />
        <Row label="Attempts" value={String(tool.retry.attempts)} />
        {!tool.idempotent ? <Row label="Retries" value="off — has external side effects" /> : null}
      </dl>
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-2">
      <dt>{label}</dt>
      <dd className="text-right text-text-dim">{value}</dd>
    </div>
  );
}

function ModeButton({
  active,
  disabled,
  hidden,
  title,
  onClick,
  children,
}: {
  active: boolean;
  disabled?: boolean;
  /** Not rendered at all — for a choice that does not apply to this field. */
  hidden?: boolean;
  title?: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  if (hidden) return null;
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-pressed={active}
      className={clsx(
        'rounded px-1.5 py-0.5 text-[10px] transition-colors',
        active ? 'bg-panel-raised text-signal' : 'text-text-faint hover:text-text-dim',
        disabled && 'cursor-not-allowed opacity-40',
      )}
    >
      {children}
    </button>
  );
}

/**
 * An array field assembled from several upstream nodes.
 *
 * **Order is load-bearing and therefore explicit.** FFmpeg's `replaceAudio`
 * takes the video first and the audio second; swapping them produces a silent
 * video rather than an error, so the list is ordered by hand and the position
 * is shown rather than implied by where a row happens to sit.
 */
function ListBindingPicker({
  binding,
  upstream,
  onChange,
  field,
  onInspect,
  fingerprints,
}: {
  binding: Extract<NodeInputBinding, { kind: 'list' }>;
  upstream: UpstreamOption[];
  onChange: (binding: NodeInputBinding) => void;
  field: string;
  onInspect?: (nodeId: string, field: string) => void;
  fingerprints?: Readonly<Record<string, string | null>>;
}) {
  const replace = (index: number, item: (typeof binding.items)[number]) =>
    onChange({
      kind: 'list',
      items: binding.items.map((entry, i) => (i === index ? item : entry)),
    });

  const remove = (index: number) =>
    onChange({ kind: 'list', items: binding.items.filter((_, i) => i !== index) });

  return (
    <div className="mt-1 space-y-1.5">
      {binding.items.map((item, index) => (
        <div key={index} className="flex items-start gap-1.5">
          <span className="mt-1.5 w-4 shrink-0 text-right text-[11px] text-text-faint">
            {index + 1}
          </span>
          <div className="min-w-0 flex-1">
            {item.kind === 'binding' ? (
              <BindingPicker
                binding={item}
                upstream={upstream}
                field={field}
                onInspect={onInspect}
                fingerprints={fingerprints}
                onChange={(next) => {
                  if (next?.kind === 'binding') replace(index, next);
                }}
              />
            ) : (
              <span className="text-[11px] text-text-faint">A fixed value</span>
            )}
          </div>
          <button
            type="button"
            aria-label={`Remove item ${index + 1}`}
            onClick={() => remove(index)}
            className="mt-1 rounded p-1 text-text-faint hover:text-state-failed"
          >
            <Trash2 className="size-3" />
          </button>
        </div>
      ))}

      <button
        type="button"
        disabled={upstream.length === 0 || binding.items.length >= 50}
        onClick={() => {
          const first = upstream[0];
          if (!first) return;
          onChange({
            kind: 'list',
            items: [
              ...binding.items,
              { kind: 'binding', fromNode: first.nodeId, path: first.paths[0] ?? '' },
            ],
          });
        }}
        className="rounded-xl border border-line-bright/50 px-2 py-1 text-[11px] text-text-dim hover:border-signal hover:text-text disabled:opacity-40"
      >
        Add another
      </button>
    </div>
  );
}
