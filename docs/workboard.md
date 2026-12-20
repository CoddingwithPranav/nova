# Workboard

A project board for everyone who can sign in to the lab — ideas, bugs,
features, tasks and research, from first thought to done. It lives at
`/workboard` in the dashboard.

## Shared, by design

Workboard data belongs to the lab, not to a person. A card one user files,
every user sees and can work on. User ids on its rows say *who did* something
(reporter, assignee, author, actor), never who may see it. A few things are
per person on top of the shared board: favourites, Daily Focus, recently
viewed cards, saved views and notifications.

## Model

`packages/db/prisma/schema.prisma`, the `Wb*` tables:

- **Workspace → Project → Card.** A project has a short `key` (`NOVA`); its
  cards are numbered under it (`NOVA-12`), the number taken in the same update
  that creates the card. A card with no project is in the **Idea Inbox**.
- **Statuses** are per project and ordered; their `category`
  (`todo | active | blocked | done | cancelled`) is what reports, "done" and
  overdue read. New projects get the eight defaults (Draft → Cancelled).
- **Card types** — Task, Bug, Feature, Idea, Research — share the common fields
  and keep their own in `fields` (steps to reproduce, acceptance criteria,
  findings…). `CARD_TYPES` in `packages/shared/src/workboard.ts` is the one
  description of each type's fields; the drawer is drawn from it.
- Checklists, comments (with `@name` mentions), attachments (uploaded
  artifacts, kept), relations (`blocks`, `relates`, `duplicates`,
  `converted_from`), time entries, milestones, templates.
- Every write appends a `WbActivity` row; an assignment, comment or mention
  aimed at someone else writes them a `WbNotification`.

## Screens

Overview, My Work, Inbox, Projects, Boards (every project by status
category), Calendar, Reports, Archived — and a project's own Board, List,
Calendar and Timeline over the same filtered cards. A card opens in a drawer
whose key is in the URL (`?card=NOVA-12`), so every card has a link.

- **Quick Capture** is lab-wide: `C` on any page, or the + beside the menu.
- **Keyboard** on a board: `j`/`k` pick a card, `1`–`9` send it to that
  column, Enter opens it, `/` filters.
- **Drag and drop** is native HTML5: a drop writes one `position` between its
  neighbours (`positionBetween`).
- **Weekly Review** and **Reports** are pure functions in `shared`
  (`weeklyReview`, `buildReport`), tested there.

## Colours

Statuses, labels and projects store a theme-token name (`state-running`),
never hex, so every theme repaints them (docs/appearance.md).
