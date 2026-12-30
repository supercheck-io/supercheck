# DESIGN.md: how Supercheck looks

The visual rules for the app (`app/`), the marketing site and the docs (`docs/`). Read this before changing any UI. The tokens it names live in `app/src/app/globals.css` (app) and `docs/src/app/global.css` (site and docs).

## 1. Theme and atmosphere

A calm tool for people fixing production. The surfaces stay neutral (white and zinc, or near-black in dark mode), and colour carries meaning. The base is shadcn/ui ("new-york", zinc, lucide icons). We follow Vercel for restraint on marketing and pricing pages and Linear for density in tables and lists. The brand is ours: the green check logo, and the colour roles below.

## 2. Colour roles

Every colour has one job. New code uses the token, never a raw palette class or hex value, except inside one of the central maps listed under Components. Older screens still have raw classes; when you touch one, move it to a token.

| Role | Token / class | Where it may appear |
|---|---|---|
| Main action | `bg-primary` (black; white in dark mode) | Primary buttons. Never give a primary button another colour. |
| Secondary action | `variant="outline"` / `variant="ghost"` | Everything else that is clickable |
| Link, focus | blue (`--color-fd-primary` on the site, the `ring` token in the app) | Text links, focus rings |
| Docs overview "look here" | `--explainer-ringing` (`#ffd84a`), text `--explainer-ringing-foreground` (`#101418`), same in light and dark | Only the interactive docs overviews. In a timeline: ringing, or needs someone now. In the steps: their numbers, and the edge of the current row. Arrows stay grey. Never as text or as a thin line on its own, it is too faint on white. |
| Area: Respond (incidents, on-call, Copilot) | `respond` (orange) | Sidebar, Cmd+K, Create menu, page header |
| Connected apps rows | A `type-*` tone | Each app row gets a letter tile tinted by a hash of its name (teal, cobalt, aqua, lime, clay, olive), which marks identity rather than type, as the on-call calendar does for people. Granted permissions show as small bordered chips with the approval screen's icon and label (violet icon only for AI investigations). |
| Area: Check (monitors, tests, jobs, runs) | `automate` (sky) | Same |
| Area: Communicate (status pages, notifications, delivery history) | `communicate` (indigo) | Same |
| AI actions (investigations, AI create, fix and analyze) | `ai` (violet) | Buttons and results of AI. Violet means AI and nothing else. The Copilot page is a Respond page, so its nav icon and header are `respond`. The AI icon is `Sparkles`; `Bot` means the Agent test type, never Copilot. |
| Every other page (Command Center, services, requirements, variables, organization, admin) | `slate` | Cmd+K, Create menu, page header. The sidebar icon stays the neutral active colour. |
| Type (test, monitor, job, variable, admin setup) | `type-*` palette from `app/src/lib/type-tones.ts` | Icons and icon chips that say what a thing is. Never status, never page chrome. |
| Status | `success`, `warning`, `failure`, plus the `TableBadge` tones | Badges, status dots and charts only, always beside a text label or an icon |
| Action icons (edit, open, run, pause, copy, delete, AI, ...) | `ACTION_ICON` in `app/src/lib/action-icons.ts`: `action-edit` (blue), `action-open` (cyan), `action-run` (lime, also Resume), `action-pause` (gold), `action-neutral` (slate: copy, download, upload, refresh, settings, archive), `destructive-foreground` (delete), `ai` | The icon only, in outline and ghost buttons, icon-only buttons and menu items. See "Action icons" below. |

Action icons:
- One colour per action on every page, read from `ACTION_ICON`; never pick a colour per page. The text label stays the default colour.
- Icons inside a `default` (black) or `destructive` button inherit the button colour. Never recolour the button itself to match the icon.
- Destructive menu items use `DropdownMenuItem variant="destructive"` (`RowActionsMenu`: `destructive: true`), which colours the icon and label together. An archive that takes the item out of use (Archive service) counts as delete; archiving a chat is `archive`.
- Action hues stay clear of the status hues (lime sits 25° or more from both success greens; gold is yellower than warning), so a Resume icon never reads as "Up". Status icons (bell on and off, status dots, Paused badges) are not actions and keep their status colours.

- **One colour per sidebar group.** Every page of a group has the group's colour in the sidebar, Cmd+K, the Create menu and its page header; a page never gets a colour of its own (`nav-areas.spec.tsx` enforces it).
- Area colours mark where you are; status colours say how something is. They never swap jobs. An area colour never shows up on a status badge, and a status colour never decorates a heading.
- Types have their own palette, separate from areas: 18 `--type-*` tokens (oklch, light and dark values). The five original test and monitor colours are Tailwind 600 in light mode and the matching 400 in dark: `sky`, `teal`, `cyan`, `blue`, `purple`; the rest use the same saturation family. Area says where you are, type says what a thing is, so a Browser test icon is `type-sky` even though it lives in the Check area. Assign a type's tone once in `TYPE_TONE` (`app/src/lib/type-tones.ts`) and read it everywhere (sidebar, the Create menu, Cmd+K, tables, pickers, dialogs) through `typeText()`, `typeTextForce()`, `TYPE_CHIP` or `TYPE_HOVER_BORDER`. Never write a palette class for a type. Type tones are for icons and icon chips (3:1 non-text contrast), not body text.
- Final mapping: tests Browser `sky`, API `teal`, Database `cyan`, Custom `blue`, Agent `purple`, Performance `purple` (the two non-functional tests share a tone; Performance still stands apart by its k6 logo); monitors never repeat a tone: HTTP `aqua`, Website `cyan`, Ping `sky`, Port `teal`, Synthetic `purple`, MCP `orchid`, AI Endpoint `fuchsia`, Heartbeat `rose` (`HeartPulse`). No monitor uses `blue`, the Custom test colour. A job takes the tone of its engine (Playwright job = Browser, k6 job = Performance). Variables: Variable `stone`, Secret `violet`, File `indigo`. `cobalt`, `clay` and `olive` tint only the Connected apps letter tiles. Admin setup: Project `slate`, Member `lime`, CLI Token `zinc`. Outside tests and monitors every type has its own tone (`type-tones.spec.ts` enforces it), so adding a type means adding a token.
- Hues used by status (green, amber, red, orange) are not used for types. `violet` (AI) and `indigo` (Communicate) are the only tones that also exist as area colours; they are given to Secret and File, which never sit beside AI actions or Status Pages.
- Brand marks (Playwright, k6, Chrome) keep their brand colours; the type tone tints the chip or text next to them. Notification provider colours (`alerts/data.tsx`) stay a per-feature brand map.
- Incident lifecycle: Triggered `danger`, Acknowledged `warning`, Investigating `info`, Fixing `purple`, Monitoring `cyan`, Resolved `success` (`app/src/lib/sre/incident-status-display.ts`).
- Status badges never use an area colour: `indigo` is reserved for the Communicate area, so Fixing and monitor Maintenance use `purple`.
- Charts use `var(--chart-1)` to `var(--chart-5)`, and raw `var(--success)`, `var(--warning)` and `var(--failure)` for bright fills. Never write `hsl(var(--token))`: the tokens are oklch.
- Contrast: Tailwind classes (`text-success`, `bg-warning/10`, `text-automate`, ...) resolve to shades that meet WCAG AA (4.5:1) on cards in light mode (`--success-strong`, `--warning-strong`, `--failure-strong`, and the 700-shade area values; 600 for communicate, still above 6:1 on white). The three `-strong` status shades also meet it on their own 10% tint. In dark mode only `--failure-strong` needs its own lighter shade. `bg-destructive` is the fill of delete buttons and badges (white text on it); `text-destructive`, `border-destructive` and `ring-destructive` resolve to the text-safe `--failure-strong`, so red text, icons and invalid fields stay readable in both themes (`status-contrast.spec.ts` checks it). Style a tag's own colour with `tagStyle` (`app/src/lib/tag-style.ts`), which keeps any picked colour readable. Don't use the raw chart `var()`s for text.
- Mermaid diagrams use the one neutral `base` theme in `docs/src/components/mdx/mermaid.tsx` (14px type, 1px borders, left to right, light/dark tokens only); pages never set colours and may only add the `ok`, `bad` or `start` class. Exception: the self-hosted architecture diagrams look as in the README.
- Interactive docs overviews (`<Explainer>` for behaviour over time, `<Walkthrough>` for who does what) share `docs/src/components/mdx/step-controls.tsx`: story buttons, then **Back**, the step counter, **Next** (filled) and **Reset**, centred on top. Each name has one icon and colour, listed in `docs/src/components/mdx/story-icons.tsx`: blue for people, teal for what the reader runs, violet for AI, and the app's own icon for a part of Supercheck.


## 3. Typography

- Geist Sans and Geist Mono, from the `geist` package (bundled font files, so builds work offline). Everything goes through `font-sans` and `font-mono`.
- Page title `text-2xl font-semibold`, card title `text-sm font-semibold` or `text-base font-semibold`, body `text-sm`, captions and help text `text-xs text-muted-foreground`.
- Numbers in tables and metrics use `tabular-nums`.
- Sentence case for headings, buttons and labels ("Create monitor", not "Create Monitor").

## 4. Components

| Need | Use | File |
|---|---|---|
| Area colour and icon of a destination | `NAV` in `app/src/lib/nav-areas.ts`: the one place that maps a page to its icon and area tone. The sidebar, command palette (Cmd+K), the Create menu and page headers read it; never pick a tone or icon per page. | `app/src/lib/nav-areas.ts` |
| Page title row | `PageHeader` with `icon` and `tone` from `NAV` | `app/src/components/shared/page-header.tsx` |
| Colour of a type (test, monitor, job, variable, admin setup) | `TYPE_TONE` in `app/src/lib/type-tones.ts`; `type-tones.spec.ts` fails if a type surface uses an ad-hoc colour | `app/src/lib/type-tones.ts` |
| Create actions (sidebar Create menu, Cmd+K Create section, the /create page) | `CREATE_ACTIONS` in `app/src/lib/create-actions.ts`: one icon, title, URL and colour per action, in /create page order. The sidebar menu (`components/sidebar-create-menu.tsx`) groups them like the sidebar and opens a submenu for types with several kinds | `app/src/lib/create-actions.ts` |
| Tinted icon (page, section or event type) | `IconChip` (`size="sm"` for sections, `"md"` for page titles) | `app/src/components/ui/icon-chip.tsx` |
| Section heading inside a card | `SectionTitle` (chip, title, count, hint, action) | `app/src/components/sre/incidents/incident-ui.tsx` |
| Info icon (ⓘ) | Page, section and form-group help: `InfoPopover`, a click-to-open popover with an icon and title header, then items (icon, bold title, muted description) or 2-5 short bullets, and an optional docs link. Items sit on a faint tint of the panel (`bg-muted/40`), never on the page colour. Never a hover tooltip, never one long paragraph. One-sentence field hints use it too, with only a title and description, so every ⓘ opens the same popover. Callouts that explain a state stay `Alert`. | `app/src/components/ui/info-popover.tsx` |
| Page help | Every page in the sidebar has one ⓘ beside its title with the same three lines: what it is, what it leads to, do this first. Add a page's text to `PAGE_HELP`. The page description says what the page is for, never "Manage X". | `app/src/components/shared/page-help.tsx` |
| List-table widths | No horizontal scrollbar on desktop. Up to two free-text columns (title, description, target, email) set `meta.fill: true`: they get a fixed share of the table (20% for one, up to 40% split between several, at least 6rem each) and truncate inside it; a fill column can set `meta.fillShare` (percent) for a smaller share; a fill column whose cell also holds an icon or badge sets `meta.fillMinClass` (for example `min-w-56`) so its text stays readable on a phone; every other data column sizes itself and shares the rest of the width; a short title column (jobs) can skip `fill` and wrap to two lines instead; created by, created and triggered by hide below the `2xl` breakpoint so tables fit without a horizontal scrollbar; row controls (`actions`, `select`, the Run button) shrink to their content, and fill text truncates using `TruncatedTextWithTooltip` (`maxWidth="100%"`), which opens the full text only when it is clipped. Never a fixed `max-w-[NNNpx]` on a text column or a character-count guess. Below the table's minimum width (mobile) the table scrolls inside its card. | `app/src/components/ui/table-fill.ts` |
| Table with nothing to show ("No results", loading) | `TableMessageRow` with `colSpan`: the message is centred in the visible part of the table and stays there when the table scrolls sideways. Never a hand-built cell that spans every column. | `app/src/components/ui/table.tsx` |
| Table footer | `DataTablePagination` (label `Total {n} {itemName}`, rows-per-page fitted to the window) | `app/src/components/ui/data-table-pagination.tsx` |
| Detail-page table beside charts | Fill the height of the row, never grow it: the card sits in an absolutely filled box and `useFitPanelRows` sets the rows per page. Long text columns (Location, Error) share the leftover width, end in an ellipsis and show in full on hover. | `app/src/components/monitors/use-fit-panel-rows.ts` |
| Time range of detail-page charts | A segmented **24h / 7d / 30d** switch (buttons with `aria-pressed` in a `bg-muted` group, the heartbeat chart toggle's look) in the Availability card header, at the right. It drives every chart and the range metric group, whose title names the range, and lives in `?range=`; the notification view and heartbeat have none. The response chart's y axis starts at 0 with round ticks and reads `formatResponseTime`, its title names what the type measures (Response time, Latency, Connect time, Run duration), buckets with failed checks get a `--failure` marker, and maintenance shows as a `--type-purple` band on both charts. Availability bars use the status fills (`--success` up, `--warning` some failed, `--failure` down) with a legend in words; a slice with no checks is a short muted tick, never a down bar. Slices follow the viewer's time zone (the hook sends it as `tz`). | `app/src/components/monitors/monitor-range-switch.tsx` |
| Filters on a detail-page table | In the card header, right-aligned and wrapping on mobile: a `Switch` with a visible `Label` for an on/off filter ("Failures only"), then an outline date button. A date picker disables days with no kept data and says why in one muted line under the calendar. The card description names the active filters, any filter change returns to page 1, and the empty row says which filter left it empty. | `app/src/components/monitors/monitor-detail-client.tsx` |
| Form with technical options | Show the one or two fields people must fill (a typed credential, a name) up front. Put raw options (URL when fixed, method, headers JSON, body template) in a collapsed **Advanced** section that opens by itself when one of its fields has an error, and starts open when an edited record or draft holds something other than the default; it never closes by itself. There is one such section per form: groups inside it are plain headings (`OptionalGroup`). In the monitor and alert forms its header is `OptionalSection`, whose `description` says in one line what is set ("GET, expects any 2xx", "After 2 failures, also on recovery"), never a secret, so nothing is hidden silently. One sheet size per form, one scroll area. | `app/src/components/monitors/monitor-form.tsx`, `app/src/components/alerts/alert-settings.tsx`, `app/src/components/alerts/notification-provider-form.tsx` |
| Long form or detail view (more than a few fields, or a record's details) | `FormSheet` on the right: `FormSheetHeader` (title, description, close X), `FormSheetBody` as the only scroll area, `FormSheetFooter` with Cancel (`outline`) then the primary action. `size="default"` (`max-w-xl`), `"lg"` (`max-w-3xl`) for wide forms, `"xl"` (`max-w-5xl` from 1024px) for two-column forms and the Requirements detail; full screen below 640px. A form with a submit button wraps body and footer in `FormSheetForm`, so the button stays inside the form. No capped scroll boxes inside the body. A delete confirmation `AlertDialog` may open over a sheet; nothing else stacks on it. Short forms (a few fields that fit at 390px without scrolling) and confirmations stay `Dialog` / `AlertDialog`, except that the create and edit forms of one object always share a container (Declare and Edit incident are both sheets). | `app/src/components/ui/form-sheet.tsx` |
| Status or category badge | `TableBadge` with a tone | `app/src/components/ui/table-badge.tsx` |
| The one answer of a page (Command Center top line) | `TopLineBanner`: a status tint at 10% with its border, an icon and the state in words, the headline, one muted line, then the main action and at most one more. People and actions sit to the right of the words, below them on phones; an AI cause gets the full width, two lines at most. Used once per page, above everything it judges. Grey, never green, when the answer is unknown or old; the rest of the page then goes greyscale. A separate `role="status"` reads it out once when the news changes, never on a refresh. | `app/src/components/command-center/top-line-banner.tsx` |
| Cards in two columns (Command Center) | Two columns of about the same height from `lg`, one on phones. Lists use `PagedList`: as many rows as keep the page free of a scroll bar, one line per text, then `Page 1 of 3` with previous and next, and a link to the full list. Phones scroll and show five rows a page. Never "Show all", which grows the page. | `app/src/components/command-center/paged-list.tsx` |
| Dates and times | One format everywhere, web and phone: `en-US`, month first, 12-hour clock ("Nov 23, 11:21 AM"; the year only when it is another one). A full date in a tooltip uses `formatTimestamp`. Only exports and API values use ISO. | `app/src/lib/date-utils.ts` |
| What a failure does (new monitor form) | `WhenItFails`: one bordered line, **When it fails**, then icon, small label and value for **Tells**, **Opens** and **Pages**, and one `outline` action at the right. Parts stack on a phone. Nobody told and no incident turns it to a warning tint and says so in words. Loading keeps the same height. Reuse it wherever a check says who hears about a failure. | `app/src/components/alerts/when-it-fails.tsx` |
| Callout (info, success, warning, error box) | `Alert` with `variant="info" | "success" | "warning" | "error"` (`destructive` for blocking errors) | `app/src/components/ui/alert.tsx` |
| Sign-in, sign-up, password, verify-email, invitation, CLI device and OAuth consent screens | One card (`AuthCard`, `max-w-md`) with `AuthHeader` (logo, optional status icon, `text-2xl` title), `AuthCallout` for every error, success and warning, `InviteBanner` for the invited organization and role, `AuthBackLink` and `AuthLegal` for links and terms, `size="lg"` buttons. Never a bare `<p>` error or a hand-built green box. Permissions to grant (MCP consent) are one bordered, divided list of `Checkbox` rows like the project picker: label, one muted line, and a `<details>` list of what it unlocks; a locked row stays ticked and says **Always on** in words. | `app/src/components/auth/auth-shell.tsx` |
| People | `UserCell` and `UserAvatar` | `app/src/components/ui/user-cell.tsx` |
| Calendar of who is on call | One bar per shift, a steady type tone per person (cobalt, teal, orchid, olive, sky, slate; from `personTones`, which lists, strips and the phone app share) as a tint with a solid left edge, always with the name. A gap is dashed, red and says **Nobody**; red never marks a person. Today has an outline. Days are buttons in a grid (arrow keys), and the picked day lists exact times and actions: beside the calendar on the schedule page, below it elsewhere. A month, or two weeks below the mobile breakpoint. | `app/src/components/on-call/schedule-calendar.tsx` |
| Free tool icon (site) | `ToolChip` and `TOOL_LOOK`: one type tone per tool, `ai` for the agent check only. The site copies the type tokens it uses from the app; `docs/scripts/area-tokens.spec.mjs` fails if an area or type token differs from `app/src/app/globals.css` | `docs/src/components/tools/tool-chip.tsx` |
| Buttons | `Button` variants (`default`, `secondary`, `outline`, `ghost`, `link`, `destructive`). Never override a button's colour with a `className`. | `app/src/components/ui/button.tsx` |

A list that also has a diagram view (the Services map) puts a **List | Map** `TabsList` first in the `PageHeader` actions and keeps the view in the URL (`?view=map`), like the Runs tabs. The map canvas (`components/sre/services/service-map-canvas.tsx`, React Flow with a dagre layout) is flat: nodes are bordered `bg-card` links, edges use `--muted-foreground`, the background is a dot grid in `--border`, and zoom and fit are ghost icon buttons with tooltips in one bordered panel, not React Flow's own controls. Status shows as an outline plus a `TableBadge` and a legend with text, never colour alone. The list stays the text alternative and the map links to it.

List tables that have a View menu (monitors, tests, jobs, requirements) hide the UUID column by default (`id: false` in the initial column visibility), and the column must stay hideable so people can show it again. Tables without a View menu, and admin configuration tables, keep it visible, except Services, which leads with the title and offers **Copy ID** in the row menu.

The sidebar (`components/app-sidebar.tsx`) runs: **Create** (black primary button, grouped menu), **Search** (opens Cmd+K), Command Center, then the groups **Check**, **Respond** and **Communicate** (the same order for everyone), a folded **More** group, and at the bottom Settings and Docs. Check, Respond and Communicate are always open; only More folds from its label, and it opens by itself when it holds the current page (`components/nav-main.tsx`). The current page's icon takes its group's colour (Check, Respond, Communicate); Command Center, More and Settings items keep the plain active style. Live counts sit at the right of an item: a `failure` dot and number for things that need attention (monitors down, open incidents), a muted spinner and number for activity (active runs), nothing at zero. Each has a spoken label, the rail shows a dot on the icon and the tooltip names the count.

Rules for chips:
- One chip per page title and at most one per card header. Rows in tables and form fields get no chips.
- A chip is decorative (`aria-hidden`). The text next to it carries the meaning.
- First run (`components/first-run/`): `/setup` has no sidebar, one column (`max-w-lg`, `max-w-4xl` for the result) with the logo on top. Its picture and the next steps in the Command Center reuse the destination's `NAV` icon and tone; a numbered circle marks an open step and a `success` check a done one.

## 5. Layout

- App pages: `PageBreadcrumbs`, then one `Card` (`m-4 shadow-sm`, `CardContent className="p-6"`) holding the feature component, whose root is `space-y-4`. The title row is `PageHeader`: page tabs (if any) and then the primary create action go in its `actions`. Search, filters and View go on a toolbar row under it, then the table (rows `h-[53px]`, cells `py-2.5`) and `DataTablePagination`. Runs is the reference list page.
- Empty lists: when a list has never had data, `DashboardEmptyState` (`min-h-[420px]`, `h-10 w-10` icon without colour, one sentence-case action) replaces the toolbar and table, and the header create button is hidden so the action shows once. A list that is empty only because of filters keeps the in-table "No results" row. Services is the reference.
- Spacing comes from the 4px scale (`gap-2`, `gap-3`, `p-4`, `p-6`). Card padding is `p-6` on pages and `p-4` inside panels.
- Radius: `rounded-md` for controls and small (`sm`) chips, `rounded-lg` for page (`md`) chips and small panels, `rounded-xl` for cards and screenshots.
- Marketing and pricing: content width `max-w-6xl`, sections separated by `py-24`, left-aligned headings, one idea per section.
- Landing page: hero, then one row of the tools Supercheck works with, then AI SRE with an example incident (`docs/src/components/landing/incident-example.tsx`), then Monitor, Automate and Communicate. The example copies a record from the demo project, says so in its caption, and changes only together with its screenshot. No customer quotes, customer logos or numbers without a public source.
- Blog posts and the changelog: prose column `max-w-3xl` with a sticky side list ("On this page", or "Releases" on the changelog) beside it from `lg`. On the changelog each release is a bordered card: version `h2`, a neutral **Latest** chip on the newest, the date and neutral count chips per section; changes of releases older than the newest two fold into a `<details>`. Compare and alternatives pages reuse the product-page sections; vendor figures always sit beside their source link and as-of month.
- Marketing cards (`docs/src/components/marketing-cards.tsx`): comparison and alternatives cards share one card style; the blog is a divided list with a logo tile per post. Supercheck is tinted `automate`. A competitor shows its logo on a white `VendorTile` (`docs/src/components/vendor-tile.tsx`, files in `docs/public/vendor-logos/`), or its initial when it has none. Blog posts set `area` and `icon` in front matter; icons follow the app (`nav-areas.ts`, `create-actions.ts`), with the Playwright and k6 marks in their brand colours.

## 6. Depth and elevation

Flat by default: borders (`border`) separate surfaces. Use `shadow-sm` on page cards and popovers only. No glows, no gradients behind content, no `backdrop-blur` on content cards. The one exception is a soft shadow under product screenshots on the site.

## 7. Do and don't

| Do | Don't |
|---|---|
| Use tokens (`text-muted-foreground`, `bg-ai/10`, `text-automate`) | Hard-code hex, `rgb()`, `hsl(...)`, or `text-green-500` for a status |
| Give every page title its area chip | Put chips in table rows or on every card |
| Keep primary actions black | Make a blue, green or gradient primary button |
| Pair every status colour with a word or an icon | Rely on colour alone to say "down" |
| Reuse `PageHeader`, `IconChip`, `DataTablePagination` | Copy a toolbar or pagination component into a feature folder |
| Check light and dark mode, at 390px and 1440px | Ship a screen you have only seen in one theme |

## 8. Responsive behaviour

- Nothing may overflow at 390px. Stat strips wrap, tables scroll inside their card, and long names truncate with a tooltip.
- Page chips stay visible on mobile. Copilot hides its chip below `sm` to give the title room.
- The marketing site stacks feature rows into a single column below `lg`, and pricing cards stack below `md`.
- Comparison tables become one stacked row per feature below `sm`, so no vendor column scrolls out of view.

## 9. Raw colour guard

`app/src/lib/design-tokens.spec.ts` counts raw palette classes (`text-green-500`, `bg-amber-100`, ...) in `app/src` and fails if the count rises above its `BASELINE`. Raw neutral greys (`text-gray-500`, `bg-zinc-100`, ...) have their own `NEUTRAL_BASELINE`; use `text-muted-foreground`, `bg-muted`, `border` and `bg-accent` instead. When you remove raw colours, lower the baseline in the same PR. Never raise it. Exempt paths: emails (clients need inline colours), `components/logo/`, the central maps (`table-badge.tsx`, `icon-chip.tsx`, `alert.tsx`; type colours live in `type-tones.ts` as tokens, not palette classes), user-chosen tag colours (`tag-selector.tsx`), and the public status pages (`status-pages/public-*`, customer branding).

Category colours with no token (user roles, file types, notification providers, priority levels) stay in one map per feature. Don't scatter them across components.

## 10. Agent checklist

Before you finish any UI change:
1. Every colour you added is a token or comes from one of the central maps in section 4, and `npx jest src/lib/design-tokens.spec.ts` passes.
2. Primary actions use the default `Button` variant.
3. New pages use `PageHeader` with the right area `icon` and `tone`. New tables use `DataTablePagination`.
4. You checked light and dark mode at 390px and 1440px (the PR Screenshots workflow covers the app tour).
5. If you added a pattern, you documented it here in the same PR.
6. You followed the design process in `.agents/skills/ui/SKILL.md`: the `frontend-design` skill was used alongside `supercheck-ui`, and the before and after screenshots were critiqued.
