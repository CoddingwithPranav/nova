# Visual

`visual.html` makes a small web page that shows some data. You give it a
request ("today's weather at home, with the next few hours"), optionally the
data, usually bound from an upstream node, and optionally a note on the look.
It sends these to Antigravity with a design brief and stores the one
self-contained HTML page that comes back.

**The model decides the layout.** It might produce a forecast strip, a bar
chart in inline SVG, a table or a single large card. A new kind of answer
therefore needs data and a request, not a new dashboard component.

## How it is shown

Wherever the dashboard previews a file, an HTML artifact is **rendered** rather
than shown as source. That covers Nova's results panel, the Files page and the
job lightbox. The preview component is `components/ui/html-preview.tsx`.

- It runs in an `<iframe sandbox="allow-scripts">` fed through `srcDoc`, with
  **no `allow-same-origin`**. The page therefore runs in an opaque origin: it
  cannot read the lab's cookies, cannot call the API as you, and cannot reach
  the page around it.
- Never open one as a blob URL in its own tab. A blob URL is same-origin, so
  the sandbox would no longer apply.
- It follows the theme. The brief allows only these variables:
  `--bg --panel --panel-raised --line --text --muted --faint --accent --accent-2
  --accent-3 --accent-4 --good --warn --bad`. `VISUAL_VARIABLES` resolves them
  from the current theme's tokens and injects them ahead of the page's own
  styles, and injects them again whenever `data-theme` changes.

## Why it strips things

The page cannot load anything external inside the sandbox. Models add Chart.js
or Google Fonts out of habit, so before storing the page, `selfContained`
removes:

- `<script src>` tags;
- external `<link rel=stylesheet|preload>` tags;
- `@import url(…)` rules.

Otherwise the result is a blank chart the model expected to load. An answer
with no markup counts as transient and is asked again. A page over 2 MB is a
permanent failure.

## Cost

It is one Antigravity generation (`resources: { pool: 'antigravity' }`,
`idempotent: false`). Nova reaches it through `run_tool`, so it needs your
approval unless *Asks first* is switched off.
