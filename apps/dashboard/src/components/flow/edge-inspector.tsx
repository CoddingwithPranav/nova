'use client';

import clsx from 'clsx';
import { X } from 'lucide-react';
import { DECISION_PRESENTATION, type ToolDto, type WorkflowEdge } from '@homelab/shared';

/**
 * What a connection carries.
 *
 * Most edges carry everything and need no configuration, which is why this
 * only appears when the source can actually decide something — a node with no
 * `decision` output has nothing to branch on, and offering the control anyway
 * would suggest a capability that does not exist.
 *
 * The routing itself lives in the engine (`planAdvance`), not here: this
 * writes `when` onto the edge and `validateGraph` checks it. Selecting a value
 * the source cannot emit is refused at save time rather than becoming a branch
 * that silently never fires.
 */
export function EdgeInspector({
  edge,
  sourceTool,
  sourceLabel,
  onChange,
  onClose,
}: {
  edge: WorkflowEdge;
  sourceTool: ToolDto | undefined;
  sourceLabel: string;
  onChange: (next: WorkflowEdge) => void;
  onClose: () => void;
}) {
  const values = decisionValuesOf(sourceTool);
  const selected = edge.when ?? [];

  const toggle = (value: string): void => {
    const next = selected.includes(value)
      ? selected.filter((entry) => entry !== value)
      : [...selected, value];

    // No values means unconditional, which is the shape every edge had before
    // conditions existed — so clearing them removes the key entirely rather
    // than leaving an empty array the engine would have to interpret.
    const { when: _dropped, ...rest } = edge;
    onChange(next.length > 0 ? { ...rest, when: next } : rest);
  };

  return (
    <aside className="w-72 shrink-0 overflow-y-auto border-l border-line bg-panel">
      <header className="flex items-center gap-2 border-b border-line px-3 py-2">
        <span className="eyebrow">Connection</span>
        <span className="truncate font-display text-xs text-text">from {sourceLabel}</span>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="ml-auto rounded p-1 text-text-faint hover:text-text"
        >
          <X size={13} strokeWidth={1.75} aria-hidden />
        </button>
      </header>

      <div className="space-y-2 p-3">
        {values.length === 0 ? (
          <p className="text-[11px] text-text-faint">
            “{sourceLabel}” always passes the run along this connection. Only a node that produces
            a decision — an approval gate — can send different outcomes different ways.
          </p>
        ) : (
          <>
            <p className="text-[11px] text-text-dim">
              Carry the run along this connection only when the decision is:
            </p>
            <div className="flex flex-wrap gap-1.5">
              {values.map((value) => {
                const presentation = DECISION_PRESENTATION[
                  value as keyof typeof DECISION_PRESENTATION
                ];
                const active = selected.includes(value);
                return (
                  <button
                    key={value}
                    type="button"
                    onClick={() => toggle(value)}
                    className={clsx(
                      'rounded border px-2 py-1 text-[11px] transition-colors',
                      active
                        ? 'border-signal bg-signal/10 text-signal'
                        : 'border-line text-text-dim hover:border-line-bright hover:text-text',
                    )}
                  >
                    {presentation ? `${presentation.emoji} ${presentation.label}` : value}
                  </button>
                );
              })}
            </div>
            <p className="text-[11px] text-text-faint">
              {selected.length === 0
                ? 'Nothing selected — this connection carries every outcome.'
                : 'Anything downstream is skipped when the decision is something else.'}
            </p>
          </>
        )}
      </div>
    </aside>
  );
}

/**
 * The decisions the source can emit, read from its own output schema.
 *
 * The same field `validateGraph` checks against, so the picker cannot offer a
 * value that would then be refused at save (ADR 0008 — one description of a
 * tool, derived everywhere).
 */
function decisionValuesOf(tool: ToolDto | undefined): string[] {
  const properties = tool?.outputSchema?.['properties'];
  if (typeof properties !== 'object' || properties === null) return [];

  const decision = (properties as Record<string, unknown>)['decision'];
  if (typeof decision !== 'object' || decision === null) return [];

  const values = (decision as { enum?: unknown }).enum;
  return Array.isArray(values) ? values.filter((v): v is string => typeof v === 'string') : [];
}
