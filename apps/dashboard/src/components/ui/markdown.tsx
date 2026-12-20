'use client';

import { memo } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

/**
 * An assistant turn, rendered as the markdown it actually is.
 *
 * Shared by the Antigravity workspace and by Nova — it started beside the
 * former and Nova shipped without it, so Nova's replies arrived as a wall of
 * hashes and pipes exactly as this comment describes. It lives in `ui/`
 * because a second copy would have been the third transcript to relearn the
 * same lesson.
 *
 * The transcript used to print the reply as preformatted text, so every
 * `###`, `**` and `|---|` arrived on screen as punctuation — a model that
 * writes a table wrote a wall of pipes. Only the *assistant* side is rendered:
 * a person types plain text, and turning their message into markdown would
 * quietly eat an asterisk or a hash they meant literally.
 *
 * Every colour is a theme token. A literal one — `text-[#b0a0c8]` included,
 * which bakes the value into the class name — opts out of all ten themes, and
 * that is how the canvas accents ended up invisible on a light ground
 * (`docs/appearance.md`).
 *
 * `remark-gfm` earns its place on tables and strikethrough, both of which
 * these models emit unprompted. Nothing renders raw HTML: `react-markdown`
 * escapes it by default and no `rehype-raw` is loaded, so a reply cannot
 * inject markup into the page.
 */
export const Markdown = memo(function Markdown({ children }: { children: string }) {
  return (
    <div className="min-w-0 text-[15px] leading-relaxed text-text [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          p: ({ children }) => <p className="my-3 whitespace-pre-wrap">{children}</p>,
          h1: ({ children }) => <h1 className="mb-2 mt-5 font-display text-lg font-semibold text-text">{children}</h1>,
          h2: ({ children }) => <h2 className="mb-2 mt-5 font-display text-base font-semibold text-text">{children}</h2>,
          h3: ({ children }) => (
            <h3 className="mb-1.5 mt-4 font-code text-[11px] font-semibold uppercase tracking-wide text-signal">
              {children}
            </h3>
          ),
          h4: ({ children }) => <h4 className="mb-1 mt-3 text-sm font-semibold text-text">{children}</h4>,
          ul: ({ children }) => <ul className="my-3 list-disc space-y-1 pl-5 marker:text-text-faint">{children}</ul>,
          ol: ({ children }) => <ol className="my-3 list-decimal space-y-1 pl-5 marker:text-text-faint">{children}</ol>,
          li: ({ children }) => <li className="pl-0.5">{children}</li>,
          a: ({ children, href }) => (
            <a
              href={href}
              target="_blank"
              rel="noreferrer noopener"
              className="text-signal underline underline-offset-2 hover:no-underline"
            >
              {children}
            </a>
          ),
          strong: ({ children }) => <strong className="font-semibold text-text">{children}</strong>,
          em: ({ children }) => <em className="italic">{children}</em>,
          hr: () => <hr className="my-5 border-line" />,
          blockquote: ({ children }) => (
            <blockquote className="my-3 border-l-2 border-line pl-3 text-text-dim">{children}</blockquote>
          ),
          // A fenced block is `pre > code`; an inline span is a bare `code`.
          // The fence styles the `pre`, so the `code` inside it must not paint
          // a second background over it.
          code: ({ children, className }) =>
            className?.startsWith('language-') ? (
              <code className="font-code text-[13px]">{children}</code>
            ) : (
              <code className="rounded-lg border border-line-bright/50 bg-panel-raised px-1 py-0.5 font-code text-[13px] text-text">
                {children}
              </code>
            ),
          pre: ({ children }) => (
            // Wide code scrolls inside its own box; the page must never
            // scroll sideways.
            <pre className="my-3 overflow-x-auto rounded-2xl border border-line-bright/50 bg-panel-raised p-3 text-[13px] text-text">
              {children}
            </pre>
          ),
          // Same rule for a table, which is the other thing that outgrows the
          // column.
          table: ({ children }) => (
            <div className="my-3 overflow-x-auto">
              <table className="w-full border-collapse text-sm">{children}</table>
            </div>
          ),
          th: ({ children }) => (
            <th className="border border-line bg-panel-raised px-2 py-1 text-left font-medium text-text">{children}</th>
          ),
          td: ({ children }) => <td className="border border-line px-2 py-1 align-top">{children}</td>,
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
});
