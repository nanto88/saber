# Saber: user guide

Saber records what you do in a web app and replays it as a **flow**. Every step remembers several ways to find its element, and it avoids random IDs, so flows keep working after the app re-renders.

## 1. Install (internal build)

1. Get `smart-recorder-<version>.zip` from the team, or build it yourself with `npm run package`.
2. Unzip it. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and choose the folder.
3. Pin the extension. Clicking its icon opens the **side panel**.

The extension runs on `localhost` out of the box. On any other site, the panel says it is not allowed there yet and shows two buttons:
- **Allow on this site:** this site only.
- **Allow on all sites:** every http and https site from now on. You can also turn this on or off in **Settings → Site access → Allow on all sites**.

Chrome asks you to confirm once. Runs on hosts in the **production denylist** stay blocked either way.

## 2. Record

1. Open the page where the flow starts, for example the create-order page.
2. Press **● Record new**. The panel shows **● recording**.
3. Use the app normally. The recorder:
   - merges typing into one **fill** step
   - turns "open a dropdown, then pick an option" into one **selectOption**, even when the list is rendered outside the field
   - turns date-picker clicks into one **setDate**
   - adds **waitForNetwork** steps for the GraphQL requests the page made
   - adds a **checkpoint** before buttons such as Submit, Create, Save, Delete, Send or Pay
4. Press **■ Stop**.

Passwords and values that look like personal data (NIK/KTP, card numbers, NPWP, e-mail, phone) are **never stored**. They become 🔒 sensitive variables, and you enter them at run time.

## 3. Check and choose selectors

Open a step (▸) to see:
- **Strategy chips** (Test-id · Role + name · Label · Placeholder · Aria · Name · Id · Text · CSS · XPath). Each chip shows its score. One click makes it the active selector. A struck-through chip was rejected, for example a random Pixel id. Hover over it to see why.
- **Why?** The detector verdicts, for example `"checkbox-DfmY" is a random Pixel useId() token` or `"…-mp-button-1" is position 1 in a numbered list`.
- **Scope**: where the selector searches, for example `dialog "Submit order?" › button "Submit"`. Press ✕ to remove a part.
- **⌖ Pick on page**: click the element in the page to rebuild the step's selectors.
- **Highlight** / **Check matches**: outline the element, or count matches for each strategy.
- **Edit raw**: change the active selector as JSON. It is validated before saving.

Use **⌖ Pick to add step** (with an action: click, fill, assert…) to add a step by clicking an element.

**Find step on hover** (Steps tab, always on; off only while recording, running or picking): with a flow open, hover an element in the page. If a step uses it, the page outlines it with the step's label, and the panel opens the step's group, scrolls to the step and flashes its card. When several steps use the same element, the page says "Steps 1, 2" and the panel shows **Next ›** to go through them.

**Hover a step card** (always on, like Find step on hover): pointing at a step card in the panel outlines its element in the page, with the step's label, until the pointer leaves the card. An element that is off screen is scrolled into view first. When the element is not on the current page, the card says **Not on this page. It runs on /…** with **Open page**, which opens that page in the target tab; hover the card again there. Steps recorded inside a frame are found by hovering them in the page instead. Off while recording, running or picking.

**Light a group:** click a group panel's header (not its buttons or name). The panel turns yellow and every element its steps use is outlined in yellow in the page, labelled with the step number, until you click the header again. The panel says how many were found on this page.

**Group results:** after ▶ Run or ▶ Run group, each group that ran shows **✓ Passed** (green) when all its steps passed, or **✕ Failed** (red) when one failed.
- It reads each step's **active** selector only, the one a run uses.
- It works in iframes and shadow roots, like Pick on page.
- It is off while recording, during a run and during Pick on page. Untick it to turn it off; the choice is remembered in this browser.
- The panel scrolls only when the Steps tab is open, and only after the pointer rests on the element for about 0.3 s.

## 4. Run and debug

- **▶ Run** plays the flow on the tab the panel is attached to. A **checkpoint** asks you before each destructive action: Continue, Skip the next action, or Stop.
  - Tick **Don't ask again for this run** and press **Continue all**: the later checkpoints of this run (all its rows) continue without asking. The next run asks again. While it is on, the run box says so, with **Ask again** to turn it off.
- Debugging is part of every run; there is no separate Debug or Dry run button:
  - **Pause** (run box) stops before the next step. **Step ▸** runs one step, **Continue ▶** runs to the next breakpoint.
  - **Pause before every step** (run box, off by default) turns the run into a step-through. You can switch it on or off during a run.
  - **⏸ Pause here** (open a step card with ▸) sets a breakpoint: the run stops before that step. Cards with one show ⏸.
  - When the run is paused, the inspector shows the element it will use, the match count, the actionability checks (attached, visible, stable, enabled, receives pointer), the network state and the values (sensitive values masked).
  - **Test this step** (on a step card) runs one step against the page as it is now.
- Runs stay on the **Steps** tab; there is no separate Run tab. A run box at the top shows the status, the controls, and any error. The run log is under **Run log**, collapsed. Each step card shows whether it passed.
- Steps are named by their number and action, for example "Step 6 · fill · Memo = {{memo}}". That is the same number as in the step list.
- When a step fails, the run **pauses** instead of ending:
  - The failed step is outlined in red, opens and scrolls into view.
  - It says what went wrong and lists each selector it tried with how many elements it found.
  - The fixes are on the card: **⌖ Pick element again**, **Retry**, **Skip step**, **+ Wait for page before**, **+ Wait 1 s before**, and **Stop**.
  - A wait inserted before the failed step runs first when you press Retry.
- **Self-heal**: each step keeps several selectors. If the main one finds nothing, the run uses another and the card says **Self-healed** with which selector was used and after how long. Press **Promote to primary** to make the one that worked the main selector (this also removes the wait below).
  - The main selector gets a head start (1.5 s by default), so a slow page is not mistaken for a broken selector.
  - When nothing is found by the step's timeout, the other selectors get extra time (3 s by default) before the step fails. The error then says "(+3 s self-heal)".
  - Change both in **Settings → Self-heal**.
- **Which page a step runs on:** each step card shows 🌐 and the page: "goes to …" for a navigate step, "on …" for the others (from the last navigate step, or the page where it was recorded). After a run it shows the real page: "ran on /a → /b" when the step moved the page. The run log and the Logs tab show the same.
- **Waiting between steps:**
  - Every step waits up to 10 s for its element to be visible, stable and clickable. Change this per step with `timeoutMs`.
  - **Automatic:** when a click or a navigation changes the URL, the next step waits until the page stops changing. This covers full page loads and single-page apps such as YouTube or an admin dashboard.
  - It waits until no elements are added or removed for 0.5 s, for at most 8 s. If the page never goes quiet (for example a playing video), the run goes on after 8 s instead of failing.
  - **Manual:** open a step card (▸) and press one of these to insert a step right after it:
    - **+ Wait (ms) before** adds a fixed pause of 1000 ms by default, right before this step (useful for a flaky selector); edit the number. It is disabled when the step before is already a pause.
    - **+ Wait for page before** is added right before this step and is disabled when the step before already waits for the page. It waits until the page settles. It can also wait until the URL contains a text (for example `v=shorts`). It fails if that URL text does not appear within 15 s.
- **Run speed:** set **Speed** in the run box to see what each step does.
  - **Fast** adds no pause (default). **Normal** pauses 0.5 s after each step, **Slow** 1.5 s, **Very slow** 3 s. **Custom…** takes a value in ms (0 to 60000).
  - You can change it during a run; the new speed applies at once. **Pause** and **Stop** do not wait for the pause to end.
  - The speed only adds time between steps. To wait for the page, use **+ Wait for page** instead (see above).
- **Step evidence (screenshots, video or chronophotograph):**
  - In the run box, set **Capture each step** to **★ Chronophotograph (one .png)**, **★ Chronophotograph by group (one .png)**, **Images (.zip)**, **Video (.webm)** or **Images + video**.
  - **★ marks the chronophotograph options**: the whole run in one sharp image that a reviewer can check at a glance. For a flow with groups, use **Chronophotograph by group**.
  - **Chronophotograph by group** splits the image into a section per group (in run order), each under a band with the group name ("Fill form › Note") and its frames, passed and failed counts. The band turns red when a step in that group failed. Steps outside any group get a "Not in a group" section.
  - The first time, Chrome asks for permission to capture pages. It is shown as "read and change all your data on all websites", because Chrome only allows screenshots with that permission.
  - **Highlight element** outlines the step's element and writes the selector next to it and in the caption.
  - Each image has a caption bar with the step ("Step 4 · click · …"), passed/FAILED and the time.
  - The images are taken just before each action, after page-level steps, on a failure, and at the end.
  - The video shows each image for 1.5 s (3 s for failures). Making it takes about as long as it plays.
  - The chronophotograph puts every step image in one PNG, in step order (left to right, top to bottom), under a title band with the flow name, start time and passed/failed totals. Failed steps have a thicker red frame. Every frame keeps the size it was captured at (Retina captures stay sharp, with larger captions), and the grid is about as wide as it is tall: 20–25 steps of a 1280 px window give an image of about 5000 × 5500 px. Screenshots for this mode are taken at higher JPEG quality (92 instead of 80). Only a run too big for one canvas (Chrome's limit is about 268 million pixels, roughly 250 steps at 1280 × 800 or 60 Retina steps) is scaled down slightly; one that would become unreadable shows an error asking you to download the images instead.
  - When the run ends, or stops on a failure, press **Download chronophotograph (.png)**, **Download chronophotograph by group (.png)**, **Download images (.zip)** or **Download video (.webm)**.
- **Where exports are saved:** every export (flow JSON, Playwright test, logs, results CSV, images, video, chronophotograph) goes to Chrome's Downloads folder.
  - After each export, a notice under the header shows the full path, with **Show in folder**.
  - **Settings → Downloads** shows the folder (the exact path is known after the first export), lets you set a **Subfolder of Downloads** (for example `Saber`), turn on **Ask where to save each file**, and **Open Downloads folder**.
  - Chrome only lets extensions save inside its Downloads folder; change that folder in `chrome://settings/downloads`.
  - Password fields and fields typed from sensitive (🔒) variables are blurred. Other personal data on the page is **not** blurred, so share these files like any screenshot of the app.
  - Captures stay in memory until you download them and are never saved by the extension.
  - Capturing adds about 0.5 s per step, because Chrome allows 2 screenshots per second. The tab must stay visible; the run brings it to the front if needed.
- **Verify stability** reloads the page and checks which stored ids or test-ids changed. Changed values are demoted, and counter patterns are learned as site rules.

## 5. Variables and datasets

**Site (top of Variables & data):**
- `origin` is the site that `{{origin}}` in steps stands for. Empty means the site of the open tab. Type a site (for example `https://www.roboform.com`) to fix it for this flow; a path after it is dropped. **Use the open tab's site** goes back to automatic.
- **Sites this flow may run on** lists where the flow is allowed. Add a site, remove one (✕), or press **+ Allow the open tab's site**. The same list is in Settings → Where this flow may run.
- A flow that starts with a navigate step can be started from any tab: it opens its own page first. Each navigate may only open a site in the list (and never one on the production denylist).
- If the flow is not allowed on the site it would run on, the run box says so with **Allow on … too** and **Edit sites**.

**Passwords and personal data:** what you type into a password field, or a value that looks like personal data (NIK, e-mail, phone, card numbers), never goes into a step. The step gets a variable named after the field, such as `{{password}}`, `{{email}}` or `{{nik}}` (a second field with the same name gets `email2`).

- **Keep?** When you press **■ Stop**, the panel asks whether to keep what you typed in those fields, one tick box per field. **Keep** stores them encrypted on this computer, for this flow's runs only. **Don't keep** drops them. Kept values are never part of the flow, an export, a run log or a screenshot, and are never shown again.
- **Values for this run:** values that were not kept are listed in the run box with password fields before a run. What you type there is used until the panel closes.
- **Variables & data** shows each such variable as **🔑 kept on this computer** (with **Forget**) or **🔒 not kept** (with **Keep typed value** once you typed one under "this run"). Both ask for confirmation. Deleting the variable, unticking 🔒 or deleting the flow also forgets its kept values.
- Clearing the browser's data for the extension makes kept values unreadable; runs then ask for them again.

On **Variables & data**:
- Add variables, mark them 🔒 sensitive (never stored or exported), and give values for this run.
- Every change to a variable (default, type, required, 🔒, scope, delete) is saved at once; a default is saved while you type. Values "for this run" are kept in memory only and are gone when the panel closes.
- **Make step values variables** turns typed values into `{{variables}}`.
- Load a **CSV or JSON** dataset (kept in memory only), map its columns to variables, then press **Run all steps once per row**. Each checkpoint then asks once for the whole batch.
- Date expressions: `{{today}}`, `{{today+7d}}`, `{{today-1m}}`, `{{startOfMonth}}`, `{{endOfMonth+1m}}`, with an optional format, for example `{{today|YYYY-MM-DD}}`. The default format is `D MMM YYYY` and the time zone is Asia/Jakarta. They also work inside dataset cells (for example a `due` column with `{{today+7d}}`): each row gets the date when it runs, and the results CSV shows that date. Any other `{{…}}` text in a cell stays as written.
- After a batch run, **Export results CSV** gives one row per dataset row, with status, error and extracted values (for example the PI number).

## 5b. Step groups, scopes and stacking

**Groups.** Steps can be arranged in groups, such as *Login*, *Create PI* and *Approve PI*, and a group can hold subgroups (*Create PI › Fill form*). There are **2 levels at most**, so a subgroup cannot hold another group. A group's steps follow each other, and a group holds whole if / repeat / forEachRow blocks. A flow without groups works as before.
- **+ Add group** (top of the Steps tab) adds an empty group panel at the end, with its name selected: type a name and press Enter. Click a panel's name at any time to rename it (Enter saves, Esc undoes).
- **⚡ Auto group** puts every step that is not in a group into groups: a group per stage (a stage ends after a click on Save, Submit, Approve, Login, Next and similar, or when the page changes), and in it a subgroup per form section (the `data-testid` or stable id the step's selectors start from). A modal opened from a section and left again joins that section; a click on the form to leave a field joins the section before it; a checkpoint joins the step it asks about. Blocks stay whole, and groups you made are not changed. Names come from the page and section ("Orders new → Save & Approve", "Customer info") — click one to rename it. **Undo auto group** stays at the top until you press **Keep**, and puts every step back as it was (renames made since are undone too).
- Each panel has its own **⌖ Pick to add step**, action list and **+ Add step**: the new step goes at the end of that group. An empty panel says so and takes steps dragged onto it. A flow without groups has these controls below its steps instead.
- **Group selected:** click step numbers to choose steps (shift-click chooses a range). A bar appears at the top: press **Group selected** (the group is named "Group N"), or first press **✎** to type a name (Esc closes the field again). Inside a group this makes a subgroup. If the result would have 3 levels, it is refused and the reason is shown.
- **Group header:** ▸/▾ collapses the group, **Skip** leaves it out of runs (until the panel closes, never saved), ⏸ pauses before its first step, **▶ Run group** runs only that group, and **▶ From here** runs from that group to the end.
- **⋯ on a group:** Record into this group, Move up or down, Make subgroup of a neighbouring group, Save as flow, **Ungroup (keep the steps)**, and **Delete group and its steps** (asks to confirm).
- A step's **↑ / ↓** buttons move it into or out of the group next to it, one group per press.
- **Groups are panels.** A group's steps sit inside its panel. Click ▸/▾ to hide or show its steps, and use **Collapse all / Expand all** at the top.
- **⇄ on a step** moves it to any group (at the end of that group), **Take out of "…"** (it goes right after its group), or **New group…** (asks for a name). The step's group is ticked in the list.
- **Drag a step by ⠿.** Drop it on a group panel to put it at the end of that group (even a collapsed one), or on a step to put it before that step, in that step's group. Hold the pointer near the top or bottom of the panel to scroll a long flow while you drag.
- The first step of an if / repeat / for each row block moves the whole block; its else and end steps cannot be moved on their own. A step that uses a group variable cannot leave that group: move the variable to the flow first, on Variables & data. Steps cannot move during a run or while recording. A group whose steps all moved out stays as an empty panel; delete it with ⋯ → **Delete this empty group** (no confirmation, nothing is lost).
- Labels, logs and errors show the group path, for example "Failed at Create PI › Fill form › Step 7 · fill". The log CSV has a `group` column.

**Recording into groups.** While recording, press **⤓ Save group & continue** (press **✎** first to type a name). The steps since the last saved group become a group; with no name, the page title (masked) is used. Recording goes on into the next group. **● Record into this group** (⋯ menu) adds new steps at the end of an existing group.

**Flow and group variables (scopes).**
- A **flow** variable is seen by every step, for example `origin`, or `piNumber` passed from Create PI to Approve.
- A **group** variable belongs to one top-level group and its subgroups. Subgroups have no variables of their own.
- A step looks up `{{qty}}` in its group first, then in the flow. The same name in two groups means two separate variables, not a conflict.
- Passwords and personal data typed while recording into a group become variables of that group. Values that steps extract go to the flow, so later groups can use them.
- On **Variables & data**, each group's variables are listed in their own section. The drop-down under the default moves a variable between the flow and a group. A move is refused, with the step numbers, when a step outside the group uses the variable. Kept values move with the variable.
- The run box and logs name a group variable as `Create PI.qty`.

**Stacking saved steps.** Stacking is done in the canvas: **⧉ Open canvas** (or ⤢) opens it; drag a saved flow from the sidebar into the line, or drop it away from the line to pick its groups or steps one by one from "Not connected". Every edit can be undone (⌘Z).
1. Tick saved flows or single groups, in the order you want them.
2. Choose where they go: at the end, after a group, or inside a group as a subgroup.
3. Check the result tree and the variable check, then press **Stack**.
- A saved flow without groups becomes one group named after it. A flow with groups can come in as one group (its groups become subgroups) or side by side. A third level is never made: deeper groups are flattened.
- A stacked piece **keeps its variables in its own group**. The check only asks about values it needs from outside (**Link** to the flow's variable, the default) or shares through the flow. Only these can conflict:
  - a different type blocks **Stack** until you choose: keep this flow's, use the saved one's, keep private, or **Rename** (suggested as the group name plus the variable, for example `createPi_qty`; you can edit it);
  - sensitive on one side only defaults to **Make both 🔒**.
- Kept values of the saved flow are copied only if you tick **Also use it here**.
- Sites of the saved flow are added. A site on the production denylist blocks the stack.

**Importing several files at once.** In **Import ▾**, pick more than one `.json` (or Playwright) file in the file dialog.
1. Each file is reviewed in turn ("File 2 of 3 · name"). Press **Import** or **Skip this file**. A rejected file shows its problems, and you skip it. **Stop importing** ends the batch; the files already imported stay.
2. At the end, the panel lists what was imported. With two or more flows, **Stack into a new flow** opens the stack dialog with them ticked in file order; **Keep them separate** leaves them as saved flows.
- The imported flows stay unchanged after a stack: the stack copies them.
- Stacked steps are a **copy**: the group header shows `⧉ from "Login" v7`, plus "source is now v9" when the saved flow changed. The saved flow itself is not changed. **Undo stack** is offered for 30 s.

## 6. Import, export and Playwright

- **Export ▾** → **Flow JSON (.json)** saves the flow. Sensitive values are always removed.
- **Import ▾** → **Flow JSON (.json)** or **Playwright test (.spec.ts / .js)**. Both check the file first and show a summary: origins, checkpoints, sensitive variables, removed values, possible personal data typed literally, and undefined variables. Nothing is saved until you press **Import**.
- **Without a file:** **Export ▾** → **Copy flow JSON** puts the same JSON on the clipboard (sensitive values and personal data left out). **Import ▾** → **Paste flow JSON** opens a box: paste one flow, or a list `[ ... ]` of flows, and press **Review**. Each flow gets the same check and summary as a file; nothing is saved until you press **Import**.
- **Playwright import** reads `page.goto`, locators (`getByTestId`, `getByRole`, `getByLabel`, `getByPlaceholder`, `getByText`, `getByTitle`, `locator`, `frameLocator`, `.first()`, `.nth()`), actions (click, fill, type, press, check, selectOption, setInputFiles, hover, waitFor), `expect(...)` checks, `waitForTimeout`, `waitForURL`, and files exported by Saber.
  - The file is read, never run. Lines it cannot turn into steps (console.log, variables, custom helpers) are listed under "lines skipped or changed" in the summary. `if`/`for` blocks are flattened: their steps run once, in order.
  - Each step gets one selector (the one in the file), so it cannot self-heal until you pick the element again or record it.
  - Relative URLs use the site of the open tab.
- **✎** (left of the flow list) renames the selected flow in place: the list turns into a name field; Enter or clicking elsewhere saves, Esc cancels. An empty name keeps the old one.
- **Delete** (next to the flow name) asks in the panel first; it cannot be undone, so export the flow if you may need it again.
- **Export ▾** → **Playwright test (.spec.ts)** produces a `.spec.ts`:
  - It uses `getByTestId`, `getByRole` and the other Playwright locators.
  - It wraps actions in `waitForResponse` for the recorded GraphQL operations.
  - Checkpoints become comments, and sensitive values come from `SR_*` environment variables.

## 7. Safety rules

- A flow runs only on the sites it lists (Variables & data → Site). A navigate step to any other site, or to a site on the production denylist, fails.
- Hosts on the **production denylist** (Settings) are always blocked. An administrator can also lock entries through Chrome policy (`prodDenylist`).
- Run logs stay in this browser only. They are deleted after the retention period (7 days by default); at most 50 runs are kept.
- **Logs tab (past runs):**
  - Each run's log is saved while it runs, so it is still there after you close the panel or Chrome. This includes a run left on a failure and a run cut off by closing Chrome.
  - The tab lists this flow's runs, newest first; tick **All flows** for every flow. Each row shows the status, start time, duration and steps passed/failed.
  - Status after a restart: **failed** means the run stopped on a failure and was not retried; **interrupted** means Chrome or the extension closed mid-run. A run still going shows **· live**.
  - Open a run to see its full log, the error with "Failed at Step N", and the results table. **Export log (.csv)** or **(.json)** saves it as a file. **Delete** removes one run; **Delete all logs** removes all of them.
  - On the **Steps** tab, when no run is going, **Last run** shows the flow's last run; **View log** opens it.
- Never run creation flows against production.
