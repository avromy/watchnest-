# Local Parent and Child UI
On a development computer with Node 22.12+ and a display, run `npm ci`,
`npx playwright install chromium`, then `npm run dev:fixtures`. The launcher
opens the Parent dashboard. Type `miri`, `ari`, `benny`, `eli` or `parent` in
the terminal to switch into a fresh synthetic browser context. Type `quit` to
close it. Restart the launcher to pick up source edits.

It copies the UI into a disposable directory under .watchnest-fixtures, excludes server/API
code and environment files, starts its own loopback server with a clean
environment, and intercepts browser API requests with the existing UI fixtures.
The ordinary browser cannot use this port for Parent/Child access. The launcher
refuses CI, production and Vercel contexts. The production build checks src for
imports of the fixture and launcher. No deployment configuration is needed.

Ari has three sample assignments. The other synthetic libraries are empty.
Requests, settings and timer mutations in this visual fixture do not persist.
Use the separate ordinary-auth workflow to verify sign-in, PIN handoff and
timer enforcement. Physical playback and remote stop require device acceptance.

Run `npm run dev:fixtures -- --smoke` locally to check the rendered role switches
and direct API denial with the packaged headless Chromium.
