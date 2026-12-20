# Appearance

The operations console ships twelve palettes. **Settings → Appearance** picks one;
it applies immediately, to every page, and is remembered in that browser.

## The themes

Nine are dark, because the console is usually read on a screen beside the
machine. Three are light, for a room with the blinds open.

| Theme | Scheme | Ground and accent |
|---|---|---|
| Instrument | dark | Cold slate and signal cyan — what the lab shipped as, and the default |
| Carbon | dark | Neutral near-black, amber accent; no colour cast on photographs |
| Nocturne | dark | Deep indigo under violet |
| Moss | dark | Green-grey ground, lime accent |
| Ember | dark | Warm charcoal lit orange; the only theme with no blue in the ground |
| Abyss | dark | True black for an OLED panel |
| Plum | dark | Dark mauve and pink |
| Harbor | dark | Teal-navy and sky |
| Antigravity Ink | dark | Near-black green lit by acid lime — the Antigravity rail |
| Paper | light | Warm off-white and printer-ink black |
| Daylight | light | Cool white and indigo |
| Antigravity | light | Warm paper, forest green action colour |

## Where the choice lives

In the **`appearance` lab setting** (`{ theme }`), shared by the dashboard and
the phone — changed 2026-09-26, when the operator asked for one look across
the two. Picking a theme on either writes it; the dashboard re-reads it on
load and whenever the tab regains focus, the phone with the rest of the lab
settings.

Each still keeps a local copy — `localStorage` under `homelab.theme` on the
web, AsyncStorage on the phone — because the first paint happens before any
request can answer; the boot script paints from that copy, and the lab's value
replaces it a moment later if they differ.

The phone has one per-device choice left: **System**, which follows the
phone's own dark/light mode instead of the lab's theme. Dark-at-night is about
the screen in hand, not the lab. A settings backup carries `appearance` like
any other section.

## How it works

`packages/shared/src/themes.ts` is the whole definition: every theme's token
values, the CSS that applies them, and the script that picks one.

1. `globals.css`'s `@theme` block declares the token **names**. In Tailwind v4
   a `--color-x` entry is what generates `bg-x`, `text-x`, `border-x`, and each
   of those compiles to `var(--color-x)` rather than to a literal. Its values
   are only a fallback.
2. The root layout injects `themesCss()` — a `:root` block with the default,
   then one `html[data-theme='<id>']` block per theme, each redefining every
   token and setting `color-scheme`.
3. `themeBootScript()`, also inlined by the root layout, reads `localStorage`
   and writes `data-theme` on `<html>` **before the first paint**.
4. `ThemeProvider` (`components/theme-provider.tsx`) exposes the current theme
   to React and writes the attribute and storage when it changes.

So switching a theme is a single attribute write, and roughly 1,700 utility
usages re-resolve. No component knows a theme exists.

### Why the boot script blocks

Every other stored preference in the dashboard is restored in a mount effect,
because reading `localStorage` during render makes the server and client markup
disagree. A theme cannot wait: an effect runs *after* paint, so a light theme
would flash the dark palette on every navigation. Writing the attribute before
React hydrates is also why `<html>` carries `suppressHydrationWarning`.

## Adding a theme

One entry in `THEMES` in `packages/shared/src/themes.ts`, and nothing else —
the selector, the CSS and the boot script's allow-list are all derived from
that array. `themes.test.ts` will then hold the new palette to the same bar as
the other eleven: eight contrast ratios, eighteen pairwise colour distances,
the `state-pending`/`line-bright` luminance direction, and a ground whose
luminance agrees with the scheme it declares.

Two of its assertions are counts — how many themes there are, and the dark/light
split — so they move with the array. That is deliberate: a palette added without
anyone noticing is a palette nobody checked.

**A theme is a token set, not a typeface.** The three faces are `next/font/google`
in the root layout, exposed as `--font-display`, `--font-sans` and `--font-mono`,
and they do not vary by theme. The Antigravity palettes are drawn from an app
that used DM Sans and Manrope; the colours came across and the fonts did not,
because importing a face per theme would mean a webfont request the token
contract has no way to express — and an `@import` in `globals.css` loads for
everybody regardless of which theme is on.

## Adding a token

Three places, and missing any one of them fails quietly:

1. `THEME_TOKENS` in `themes.ts`.
2. The `tokens` record of **every** theme — the test asserts each theme sets
   exactly the declared tokens, so a miss is caught.
3. The `@theme` block in `apps/dashboard/src/app/globals.css`, or the utility
   class will not exist. Nothing errors; the class simply does nothing.

## The trap

**A colour written as a literal opts out of every theme.** That includes an
arbitrary Tailwind value like `text-[#b0a0c8]`, which bakes the colour into the
class name. The node-category accents on the canvas were exactly that, and on a
light ground they were near-invisible; they are `--color-category-*` tokens
now. So is the minimap's state palette, which had been a hand-copied duplicate
of the job-state colours with a comment saying the minimap could not read them
— React Flow applies `nodeColor` as an SVG `fill`, which resolves a `var()`
like anything else.

### Panels are opaque

There is no `backdrop-blur` in this dashboard and no panel drawn at partial
alpha over something moving. Nova's surface was the one exception — four frosted
panels over a full-bleed hologram — and every one of them was harder to read
than the same panel on any other page, while looking like a different product.
The orb has a panel of its own now and the rest are `bg-panel`.

A tint over a *static* ground is a different thing and is fine: the status
washes (`bg-state-failed/5` and friends) carry meaning and sit on the page's
own background.

### React Flow

The canvas is a third-party component with its own stylesheet, and it is
themed through the `--xy-*` contract it publishes: every rule in
`@xyflow/react/dist/style.css` reads `var(--xy-thing, var(--xy-thing-default))`,
so one block in `globals.css` setting the un-suffixed names re-skins the
ground, the dot pattern, the controls, the minimap, the attribution and every
edge and handle the app does not paint itself. `colorMode` on the `<ReactFlow>`
element follows the theme's `scheme` and picks the library's own defaults for
anything not listed.

Two traps found doing this:

- **That block must not be inside `@layer base`.** Tailwind v4 puts its
  utilities in a cascade layer, and unlayered CSS beats layered CSS whatever
  the specificity — so the library's unlayered stylesheet beat the `bg-ink`
  class that was on the canvas, and the ground stayed React Flow's `#141414`
  on every theme. The class was being applied and losing, silently.
- **`.react-flow__attribution a` needs an extra class to win.** The library
  hardcodes `color: #999` there with no variable behind it, at identical
  specificity, and its stylesheet loads after `globals.css`.

The library does resolve `var()` in the SVG attributes it writes — the
minimap's `nodeColor` lands in `style.fill` and computes correctly. An earlier
comment in `workflow-canvas.tsx` claimed the opposite and justified a
hand-copied duplicate of the job-state palette; it was wrong, and checked in a
browser.

The one deliberate exception is `components/brand/brand-mark.tsx`: a platform's
brand colour is an identity, not a state. YouTube is red on every ground.

## What the tests cover

`packages/shared/src/themes.test.ts` — the dashboard has no test runner, which
is why the palettes are data in a package that does. Per theme:

- every token set, every value a valid `#rrggbb`, no two palettes identical
- body text at 7:1 on both the page and a panel; dimmed text at 4.5:1; faint
  text at 3:1
- the accent, all six job states and all three telemetry traces at 3:1 on the
  page; all eight category accents at 3:1 on a panel
- borders distinguishable from the surfaces they sit on
- the six job states mutually distinguishable by **CIE76 distance**, not
  contrast — a cyan and a green of the same lightness have a contrast ratio
  near 1:1 and are plainly different, and telling one job state from another is
  that problem, not a legibility one
- `state-pending` clear of `line-bright` in the right direction for the scheme
- the ground pointing the way the declared `scheme` says

Plus `resolveThemeId` falling back for anything unknown, and `themesCss()` /
`themeBootScript()` agreeing with the registry they are generated from.

## Omarchy themes

The twenty-two Omarchy desktop themes are lab themes too (`omarchy-*` ids,
`packages/shared/src/omarchy-themes.ts`), generated from
`~/.local/share/omarchy/themes/*/colors.toml` by `node scripts/omarchy-themes.mjs`.
Ground, text and accent are Omarchy's own; a colour is moved in lightness only
where it would miss the readability bars, and a monochrome theme (Vantablack,
White, Solitude, Lumon) borrows the lab's state hues so a failed job still reads
red. Re-run the script when Omarchy adds a theme, and update the counts in
`themes.test.ts`.
