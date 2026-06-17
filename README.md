# FB Page Reactor Inviter

A Chrome extension that bulk-clicks the native **"Invite"** buttons in the
"People who reacted" list of your Facebook **Page** posts — so you can invite
reactors to like your Page without clicking each one by hand.

It only clicks the buttons Facebook itself shows as actionable. It never touches
people already **Invited** or who are **Following**. Pacing is randomized and
capped to stay human-like.

> ⚠️ **Read this first.** Automating actions on Facebook can violate Facebook's
> Terms of Service and may result in temporary action blocks or, in the worst
> case, Page/account restrictions. There is no official API for inviting
> reactors, so this works by clicking the page like you would manually. Use
> conservative caps, don't run it constantly, and use it at your own risk.

## Install (unpacked)

1. Open Chrome and go to `chrome://extensions`.
2. Turn on **Developer mode** (top-right toggle).
3. Click **Load unpacked**.
4. Select this folder: `fb-reactor-inviter`.
5. (Optional) Pin the extension from the puzzle-piece menu.

## Use

1. Go to your Page and open a post that has reactions.
2. Click the post's **reaction count** (the little emoji cluster / number) to
   open the list of people who reacted.
3. Switch to the **All** tab in that dialog.
4. A **Reactor Inviter** panel appears at the bottom-right. Press **Start**.
5. Watch the log. Press **Stop** any time.

The toolbar icon's popup can show/hide the panel.

## Settings (in the panel)

| Setting | Default | What it does |
|---|---|---|
| Delay min / max (s) | 1 / 3 | Random wait between each invite |
| Session cap | 100 | Max invites in a single run |
| Daily cap | 1000 | Max invites per calendar day (remembered across runs) |
| Break every | 30 | After this many invites, take a longer (10–20s) pause (0 = off) |

**Speed vs. risk.** Facebook doesn't publish invite limits and throttles based
on *rate*, not method. The 1–3s default invites ~100 people in 2–3 minutes and
still looks human. You *can* set the delay to **0** for an instant burst, but
that is the most likely setting to trigger a temporary action block — not
recommended on an established Page. If Facebook shows a "you're going too fast"
/ "temporarily blocked" message, the extension stops itself automatically.

**Runs in the background.** Chrome throttles timers in hidden tabs, which would
stall the loop when you switch away. To prevent that, while a run is active the
extension plays a **near-silent audio loop**, which marks the tab "audible" and
exempts it from throttling (a muted speaker icon may appear on the tab — that's
expected). The loop then keeps going when you switch tabs. It only survives tab
*switching* — if you **close the tab or navigate away** from the page, the run
stops. (Note: Facebook's CSP blocks Web Workers, so timing uses `setTimeout`;
the audio keep-alive is what keeps it unthrottled.)

## How it works / maintenance

Facebook's CSS class names are obfuscated and change often, so the extension
targets stable `aria-label` values instead:

- Invite (actionable): `div[role="button"][aria-label="Invite"]`
- Invited (skip): `aria-label="Invited"` + `aria-disabled="true"`
- Following (skip): `aria-label="Following"` + `aria-disabled="true"`

These labels are **English**. If your Facebook UI is in another language, edit
the `BTN` object near the top of `content.js` to match your language's button
text. If Facebook redesigns the dialog and it stops working, the selectors to
update all live in `content.js` (`findReactionDialog`, `actionButtons`,
`findScrollContainer`).

## Files

- `manifest.json` — MV3 manifest
- `content.js` — panel UI + invite loop (all the logic)
- `styles.css` — panel styles
- `popup.html` / `popup.js` — toolbar popup to toggle the panel
