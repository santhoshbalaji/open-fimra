# Control room

Sign in with your department account to open your first assigned workspace. The header shows your workspace and assigned area. If the account has no workspace role, ask your workspace administrator to assign one, or use **Switch account** to sign in with another account.

The top bar holds the menu: **Map**, **Cases**, **Returns**, **Preparation** and **Dashboard**. **Cases** switches between **Cases** and **Incidents**. **Returns** has tabs for **Daily**, **Field reports**, **Situation** and **State**. **Settings** is one page with a list of sections, opened from the person menu. A national workspace shows **States** and **Returns** instead. Each person sees only the pages their role can open. The person menu also switches unit, theme, language and low bandwidth, and switches account or signs out. On a phone, the top bar is slim and tabs at the bottom open **Map**, **Cases**, **Returns** and **Dashboard**; **Menu** holds the rest. Use **Search** or Ctrl+K (Command+K on a Mac) to find a page by name. Links keep the selected workspace and filters. Older addresses, such as `/monitor/alerts` or `/reports/daily`, redirect to the new page with their query. Refresh keeps the current view, and Back restores the previous view and its list position.

**Map** is the home page on a computer. It is the public fire map with the department's work in a panel beside it; on a phone the map is on top and the panel below. The panel shows the unit and the time, **All hotspots** or **Large fires**, a time of **24 hours**, **7 days**, **Season** or a past month or season, and the number of possible fires. **Work now** lists **Due now**, **Needs a unit**, **Waiting for a report** and **Waiting for review**; each opens its cases in the panel and shows only them on the map. The units one level down follow, with their open and late cases. Choosing a unit goes down a level, with a back step and an address you can share. The map's dots, the panel's numbers and the work lists come from the same server query and refresh every minute.

The map draws hotspots as small dots in the public map's age colours, steady heat as open rings and large fires with a ring, over tree cover and the department's own boundaries. **Layers** shows and hides them, **Filters** chooses tree cover or all land and steady heat, **Near me** finds your place and **TV view** fills the screen. Close in, **Map** and **Latest** switch to a satellite picture unless an administrator turned outside pictures off in **Settings → Response times**. Every dot is also in the **Hotspots in view** list in the panel, for the keyboard. If hotspot tiles fail, the map says so and the lists still work.

A case opens in the panel: its place and step, its due time and next step with one main button, its satellite passes with a stepper and pixel outlines on the map, the people on it and the help asked, its timeline, and folded parts such as places seen before and land. Less common steps are under **More**, with **Copy message** to share the case. **Choose** the lead from the duty list: people on duty where the case lies, then helping units, then everyone in its units, with an optional note. Incidents open the same way.

**Cases** is a table of open cases with the work lists as tabs, due first, an area choice and **Map ›** for each case. On a phone each case is a stacked row. **Export** is beside the area choice. Field staff and range officers see **My work** on **Dashboard**, their first page on a phone: their cases by due time, help asked and a link to their map.

Choose **Dashboard** to see detections by tree cover class, routed cases by queue and step, and times to acknowledgment, arrival and control. The map, queue and dashboard keep the same filters when you switch views. Today's detections start at midnight in India. A root grant also shows each feed's health.

The chart has a matching data table. With **Low bandwidth** the dashboard skips the chart and keeps the numbers and table. The browser remembers your choice when storage is available.

## Incidents

Choose **Cases → Incidents** to see related cases grouped by place and time. The list uses the same time window, tree cover class and unit. Each row shows how many cases you can see, their places, when the latest observation was recorded and the incident's own step. Open an incident to read its timeline and record a step. Choose **Show incident on map** to see its cases on the map. A step on the incident also moves each member case that you could move the same way. Choose a member case to open its own details. A merged incident links to the incident that now holds its cases. The incident screen loads only when you open it, so it adds nothing to the first download.

## Forms

Root administrators and division officers see **Forms** under **Settings**. The screen lists national templates, state forms and division forms, with each version's status, the template it extends and how many reports were filled in on it. Published versions open read-only; earlier reports keep showing with the version they used.

- **Add a national template** takes a template file from a national body. It is published at once.
- **Extend** starts a state form from a national template, or a division form from a state form, when the template allows it. Parts the template locks show **Locked by template** and cannot be changed.
- **New state form** starts a blank form, and **Start version 2** copies the latest version.
- **Template file** downloads a published version with its level and template rules, for another workspace to add.

The designer has three views. **Design** shows the sections and questions. Choose a type under **Add** to put it after the selected item, or drag it into place. Drag the handles to move items, or use the arrow buttons or Alt with the up or down arrow on a selected row; **Move to** puts an item in another section or group. Select an item to change its key, question, hint, limits, choices and when it is shown. With **Let states extend this form** (or divisions) switched on in the form settings, each item can be locked for the forms that extend it. **Preview** shows the form read-only as people will fill it in, with its conditions in plain English. **Form file** shows the form in the [form format](../../packages/form-schema/SPEC.md) for stages, shared lists and layout. The shared validator checks the form as it changes and lists each problem in plain English; choose a problem to go to the item. **Publish** saves the draft and freezes the version.

The designer and its validator load only when you open **Forms**, so they add nothing to the first download. The read-only renderer in [`src/forms/form-preview.ts`](src/forms/form-preview.ts) takes a form and, optionally, a submission's answers, so other screens can show a report with the version it used.

## Field reports

When a workflow step has a report form, the case's details list it under **Reports**. Choose **Fill in** once the case has reached the step. The form opens in a dialog, a page at a time, in the language you choose when the form has translations. Questions appear and disappear with their conditions, cascading lists offer only the choices that go with the earlier answer, and calculated values and values from the case fill in by themselves. Add or remove entries of a repeating group, such as teams. Type a position as longitude and latitude or add your own position; tracks and areas take one position per line. Photos and files upload to the case as you add them, and a signature is drawn in the box and saved. **Send report** checks the answers with the server's rules first and lists what needs fixing beside each question. The server's own problems show the same way. A form filled in over several steps shows the earlier answers read-only.

Choose **Returns → Field reports** to list field reports with the shared time window, tree cover class and unit. Choose **Awaiting review**, **Approved**, **Returned** or **All statuses** under **Report status**. You can also pick one form. Open a report to read it with the form version it was filled in on. A supervising officer on the case, a division officer at division level or above or a state administrator, can **Approve** it or **Return with a note**. A returned report no longer counts, so the case waits for a new one. Decisions never change. **Export** beside the list exports the same reports; with one form chosen, the file has a column for each answer.

The report screens load only when you open them, so they add nothing to the first download.

## Exports

Choose **Export** on **Cases** to save what you can see as a file. Choose cases or the detections on the map, then a format. GeoPackage is recommended for QGIS. The export uses the shared time window, tree cover class and unit, and for cases the work list you have open or all you can see. The dialog shows progress and then a download button. Only you can download the file, until it expires. Press Escape or **Close** to return to the **Export** button.

## Situation reports

Choose **Situation report** to make a printable summary of one unit. Choose the unit, which starts at your highest unit, and one day, a range of days or the past hours, then **Show report**. The report has the key numbers, a map of the unit with the period's cases and incidents, detections and cases, response times, incidents, field reports, cases past their time limit and a table for each unit one level down. The numbers are the dashboard's numbers for the same period and unit, and the report shows only what your role can see. Times are in India Standard Time, so a printed report reads the same everywhere.

When the report is ready, the controls fold into its scope. Choose **Edit scope** to change the unit or period. **Prepare PDF** draws the report you are viewing, then changes to **Download PDF**. If preparation fails, use **Retry PDF**. Only you can download the file, until it expires. **Print** prints the report in light colours without the menus and buttons.

The map uses the workspace's own boundaries and tree cover. A slash marks closed cases and incidents, and the table below the map lists the number of markers by class and status. The report screen loads only when you open it.

## Layers

Sign in as a state administrator at the workspace root and open **Layers**.
Choose an existing layer or create one, select the file, and enter the field
names to import. The screen checks the upload in the background and lists any
problems that need review.

Open an upload and choose **Run preview** to check the last 30 days of
detections. You can change the window to 1–90 days. Open a result group to see
examples. A blocking problem requires a corrected upload. If units disappear,
the preview lists the grants that publishing would remove. Review the list and
confirm the removal before publishing. The screen shows progress as recent
detections are checked again.

## Run locally

Use Node.js 24.15 or later in the 24.x series, with Corepack. Run these commands from the repository root.

```sh
make dev
make web-install
make web-dev
```

Run the [core API](../../services/api/README.md) in a separate terminal for workspace access and detection tiles. Open <http://127.0.0.1:4200>. Choose **Sign in** to open your department’s sign-in page. For example, use `state.admin` with the password `demo`. The account menu contains **Sign out**. The theme follows your system until you choose a theme from the header or phone menu.

For a remote development host, forward the web, sign-in and API ports to your computer. For example, run `ssh -L 4200:127.0.0.1:4200 -L 18180:127.0.0.1:18180 -L 18090:127.0.0.1:18090 dev@devhub`, then open the same local address.

## Configuration and assets

[public/config.json](public/config.json) sets the sign-in issuer, public client ID and core API address. The app reads it at startup. Keycloak uses the authorisation code flow with a one-time proof key (PKCE). The callback and sign-out return addresses use the web app's own origin. A static host must serve `index.html` for app routes, including `/map`, `/cases/*`, `/returns/*`, `/preparation`, `/national/*`, `/settings/*`, `/dashboard`, `/restricted`, `/callback` and `/signed-out`.

The map loads the signed-in workspace’s published reference tiles and fits to its boundary. The synthetic GeoJSON in seed/demo-state remains available for seed generation and import tests. The map uses local fonts and a bundled worker and needs WebGL. Only the configured API receives your access token.

The two palettes in [src/tokens.css](src/tokens.css) map the shared [design tokens](../../docs/design-system/tokens.json) to Tailwind. Regenerate the mapping with `node scripts/theme.mjs` when the design tokens change.

## Checks

```sh
make web-lint
make web-test
make web-build
```

Run `make dev db-migrate seed-test demo-detections shell-walkthrough` for a headless Chromium check of the four demo profiles, keyboard search, refresh and Back. It checks the top bar, bottom tabs and phone menu with axe in both themes and languages at desktop, tablet and phone sizes and saves screenshots to `~/open-fimra-screenshots/u4`. Use `WEB_PORT` for a different loopback port allowed by your sign-in realm.

The build writes the static app to `apps/web/dist/web/browser/`. Press Ctrl+C to stop the dev server.

The first download should stay under 165 kB compressed, for slow mobile connections in the field. The production build reports the size of the first download. The map library, its styles, charts and every screen except the shell load afterwards. For icons, use the `fimraIcon` directive in [`src/ui/icon.ts`](src/ui/icon.ts), for example `<svg fimraIcon="bell" aria-hidden="true">`. It draws Lucide icons from `@ng-icons/lucide`; add a new icon to its list. The build warns above 620 kB and fails above 700 kB before compression.

**Settings → Field phones** lists the phones where you are signed in to the field app, with their status and whether they get notifications. Remove one you no longer use. State administrators and division officers also see the phones of people in their units and can wipe a lost one: it deletes its field data and sign-in the next time it connects. See [field phones and push](../../services/api/README.md#field-phones-and-push).

**Settings → People** is for the state administrator at the workspace root. Add people one by one or from an Excel or CSV sheet, with a user ID and no email. Each new person or password reset gives a first password on a slip to print, eight to an A4 page, or a message to copy. It is shown only once. You can also change a person's role and unit, and stop or start their account. See [People](../../services/api/README.md#people).

**Settings → GIS link** shows the workspace's read-only GIS link address and QGIS steps. Each person can make personal access keys for desktop GIS there, see when each was last used and revoke them. A new key is shown once. See the [GIS link](../../services/api/README.md#gis-link).

A case shows its current step and due time. Choose the main button or another step under **More**, add a note if needed, and save. For a field step, allow the browser to share your location. A supervising officer can enter a reason for a location exception. Ending the workflow requires confirmation. A step with an assigned form, such as the starter pack's first report, needs its submission before the case can move on, and the timeline shows the reason when a move is refused. See [Field reports](#field-reports).

## First-run setup

On a fresh install, the first signed-in user sees **Set up Open FIMRA**. Enter the setup code from the core API's log and choose the state from the list. The person who does this becomes the state administrator. Possible fires in the state from fimra.cloud reach the workspace from then on, with no map file or NASA key. National mode is shown but not available yet.

The wizard then opens for root administrators until it is finished. Its steps are listed on the left, or across the top on a phone. Each says in one sentence what happens next, and it opens again at the first step not done:

1. **State** shows the choices made when setup started.
2. **Levels**: choose a preset, such as State → Circle → Division → Range → Beat, and edit the English and Hindi labels.
3. **Units**: the same screen as **Settings → Units**. Type units one by one, or paste or upload an Excel or CSV sheet, with each unit's name, level, parent and districts. **I will do this later** keeps the whole state as one unit that gets every case.
4. **People**: the same screen as **Settings → People**. When the server sends email, officers can also be invited by email.
5. **Starter forms**: lists the starter forms and where each is filled in. Switch them on to add and publish them and put them on their workflow steps. Forms the workspace already has with the same names are left as they are. You can also skip this step.
6. **Finish** shows a summary and opens the map.

Map files, a NASA key, email and the GIS link are optional and sit under **Optional, later** in **Settings → Setup**, next to the one switch for fire data from fimra.cloud.

**Settings → Units** lists units with their level, districts and people. Add, rename, move and close units there, and rename levels. A district covered by one unit sends its possible fires to the lowest unit that covers it. A district shared by more than one unit sends them to **Needs a unit** at the common parent, with the units of that district suggested. A map file added later keeps the units from the list, their people and their cases: each is found by its code or name under the same parent. See [Units from a list](../../services/api/README.md#units-from-a-list).

**Cases → Official message** lets an officer type in a fire message from the Forest Survey of India with its number, time and position. It opens a case, or joins the case of the same fire, and the case shows the source and number. It is typed in by a person; there is no live link to FSI. See [Official messages](../../services/api/README.md#official-messages).

While fire data from fimra.cloud is late, every page shows a short note with a clock.

**Leave setup for now** returns to the control room. **Settings → Setup** opens the wizard again. After it is complete, choose **Reopen setup** from that screen.

`make wizard-walkthrough` drives these screens in headless Chromium on a fresh database, with a made-up fire data server, and saves screenshots to `~/open-fimra-screenshots/first-run-wizard`. It uses rootless Docker, port 4200 and your stack's ports from `.env`. Set `WEB_PORT` to use another web port that your sign-in realm allows, such as `make wizard-walkthrough WEB_PORT=4203`.

## Notifications

The bell in the top bar shows the unread count. Open it to see the newest
notifications first and use **All** or **Unread** to filter the list. Use
**Mark as read** on one notice or **Mark all as read** for the whole inbox.
Opening an case or feed notice also marks it as read and takes you to the
case or the dashboard's **Feed health** section. Case links also work after
sign-in and can open older cases. Press Escape or choose **Close** to return
focus to the bell.

Run `make dev db-migrate seed-test demo-detections notifications-walkthrough`
on a disposable development stack to check the inbox with a keyboard and axe
in both themes at desktop and phone widths. It adds synthetic notices to the
demo inbox and saves screenshots to `~/open-fimra-screenshots/u9`.

## Atlas design system

Open `/design-system` locally or `/design-system?preview` on a built copy. The
guide uses the agency components. The public site's Atlas reference is at
`/design/`.

| When you need | Use |
|---|---|
| A page heading | `fimra-page-header` with `fimra-breadcrumbs`, a human-readable title, scope and the primary or secondary action slots. Put codes and timestamps below the title. Routed pages inherit the shell heading. |
| A surface or headline number | `hlmCard` for grouped content and `fimra-stat-tile` for a headline number. Give each count a period and source. |
| Tabular data | `fimra-data-table` for results with sorting, paging or selection. Use `hlmTable` and `hlmTableContainer` for static tables. Supply a caption, mark numeric columns and keep row actions easy to reach. |
| A status | `fimra-status-badge` with visible text and a named SVG icon. Use plain Helm badges for categories. |
| Loading, empty, delayed or failed data | `fimra-state-region` with descriptive state text. Offer a next step for empty results and wire Retry to the same request. Keep the last data visible during refreshes. |
| Actions and fields | `hlmBtn` and `hlm-field` with a labelled input, select, checkbox or switch. Group exclusive options using the segmented view switch or a radio group. Give icon buttons an accessible name. |
| Details and confirmation | A titled dialog or `fimra-side-panel` with a Close control. Use a dropdown for short action lists. |

Use the generated semantic tokens in `src/tokens.css`. After editing the
shared [token source](../../docs/design-system/tokens.json), regenerate with
`node scripts/theme.mjs` from this directory. The app takes the public site's
look from the `look` group, which also writes the site's `look/tokens.css`.
Use IBM Plex Sans for text, headings and numbers, and FIMRA Mono for IDs,
coordinates, timestamps as data and codes. Keep explanatory prose within 62 characters per line. Allow
Hindi controls to wrap and retain normal tracking.

Use the dark button for the one main action in a view, blue for links, fire
colours only for hotspot age and copper only for the logo. Hotspot age uses the
site's groups: last 24 hours, 1 to 3 days and up to 7 days. The MapLibre and
chart palettes are generated alongside the theme. Use a white ground, 1 px
dividers and no cards inside cards, an 8 px radius on controls, cards and
tables, and 10 px on dialogs and sheets. Shadows belong to
floating surfaces. Interactive targets are at least 44 × 44 CSS pixels.

Use agency terms such as cases, routing, units and beats. Describe satellite
detections as possible fires and use tree cover for land cover. Keep village
names out of the interface and use synthetic examples. Keep the independence
notice and the 112 link visible in the shell.

Run `corepack pnpm lint`, `corepack pnpm test`, `corepack pnpm typecheck` and
`corepack pnpm build` here. CI runs the same lint, including generated-token,
custom-property, colour, status icon and wording checks. The wording check
reads visible Angular labels, translated strings and bundled starter forms. For the browser guide check,
run `src/design-system/check-browser.mjs` next to Playwright and axe-core
with `WEB` set to the app and `SHOTS` to a folder outside the checkout.
The shared stack walkthroughs cover signed-in roles and workflows.

## Interface languages

The account menu remembers the interface language for each signed-in user in the
browser. With no saved choice, the app uses the workspace's configured language,
then the browser's preferred supported language, then English. Set
`workspaceLanguages` in `config.json` to a map from workspace addresses to
language codes, such as `{"demo":"hi"}`.

Angular uses a small runtime catalog so one build supports language switching.
English messages travel with their screens and the app downloads a translated
catalog only when it needs it. This keeps the extra language files outside the
initial 165 kB gzip budget. To add a language, copy `public/locales/en.json` to a
file named for its language code, translate the values and add the code to
`languages` in `config.json`. Keep placeholders such as `{0}` in the translation.
Run `make check` to check that English and Hindi have the same messages.
