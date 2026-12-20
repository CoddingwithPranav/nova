# Momentum

A personal growth adventure, private to each account, at `/momentum`. It
turns real progress into a world that grows — five regions, a character, a
companion, quests at three sizes — and it never punishes a missed day.

## Private, by design

Every `Mo*` row carries `userId`, and every query is scoped by it. One
account never sees another's adventure (contrast Workboard, which is shared).

## The promises, in code

`packages/shared/src/momentum.ts`, tested in `momentum.test.ts`:

- **Nothing earned is taken away.** XP is an append-only ledger (`MoXpEvent`);
  levels, region stages, achievements and unlocks only go up. A quest that
  changes state writes the *difference*, so a mistaken tap undoes the same
  day — but a missed day subtracts nothing.
- **Starting counts, and is told apart from finishing.** Each quest has Easy,
  Normal and Challenge versions; "I started" (the minimum action) earns
  `START_XP` and its own celebration, "Done" earns `xpFor(level, minutes)`.
- **Rest is not a miss.** A rest day is drawn as rest in the calendar and
  scores 0 in Daily Momentum; it keeps the run going.
- **The companion is never sad.** `companionMood` has no sad mood.
- **Healthy engagement:** no endless feeds, no reward boxes, no shame
  notifications, nothing needs opening twice a day.

## The day

`GET /momentum/today` creates the day lazily on first read: one main quest
(the commitment marked main if scheduled today, else the first scheduled),
the side quests for this weekday, and a bonus adventure. Onboarding seeds
five small commitments — never twenty.

## Quick Reset AI

One tap → the Guide understands the moment → one recommended activity →
start. `POST /momentum/reset` asks the existing Guide (Antigravity, no second
chatbot) for a single activity in one of five categories — learn, mind, move,
discover, start — shaped by the optional feeling, time and energy, the
person's goals, what they learned before and what they marked helpful
(`rankCategories`). The reply is validated (`parseResetActivity`); when the AI
cannot answer, the offline `RESET_LIBRARY` does, so the button always works.
XP is awarded only on completion ("Was this helpful?" tunes the next pick).
A lesson's source link is rendered only when it is http(s) (`isSafeLink`).
It is a practical activity guide, not a therapist.

## Everything else

- **Mind:** meditation sanctuary (breathing circle, a 3 → 5 → 7 → 10 minute
  journey, ambient sound generated in the browser), Pause & Choose (six
  private steps, never scored), Focus Shield, mind challenges.
- **Learn:** skill trees (finishing a node unlocks its children), SM-2
  spaced-repetition cards, the English adventure (dictation where the browser
  supports it, Guide feedback), explain-a-concept, My Discoveries.
- **Happiness:** Surprise Me (one finite activity, never a list), the
  activity library, the Memory Garden and a monthly memory page.
- **Career:** the 11-milestone campaign, the job-application pipeline (10
  statuses; applying, interviewing and offers earn XP once), monthly boss
  battles.
- **Calendar:** each month a chapter with a banner (upload, or an
  `image.generate` Job read back on the next visit), title and intention;
  day cells show completed, partial, missed and rest apart.
- **Progress:** Daily Momentum (can dip), Long-term growth (only climbs),
  Consistency (with recoveries marked), Life balance (never negative).
- **Guide:** chat, planning, mock interviews and English practice threads,
  all held to `GUIDE_RULES` (no shame, no diagnosis, everything optional).

## Colours

Everything is drawn from theme tokens, including the world scene. Skin and
hair are the one literal-colour exception — a person's colours, not a
theme's, for the reason `brand-mark.tsx` is one.
