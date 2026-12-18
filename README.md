# sleepmoore.app

**Looking for Sleep Moore, the free sleep sounds app? The official website is https://sleepmoore.app.** This repository holds only the website's source code.

The public website for the Sleep Moore app: home, sound library, stories, meditations, guides, support and privacy policy. Built with [Astro](https://astro.build) 7 and served by GitHub Pages at https://sleepmoore.app (DNS at Namecheap). The app itself lives in a separate private repository.

## How it fits together

- `src/pages/`: one file per page. `index.astro` is the home page; `support.astro` and `privacy.astro` build to `/support/` and `/privacy/`; `worlds/[id].astro` builds one page per world (`/worlds/rainy-cabin/` and so on). A new page is a new file here, wrapped in the `Base` layout.
- `src/data/worlds.ts`: the sound worlds and sounds, read by the pages at build time **and** by the sound engine in the browser. Name, copy, layers and default levels, and each world's living-scene effects. Add a world here (plus its picture in `src/assets/scenes/<id>.jpg` and colour in `scene-colors.json`) and it gets a page, a mixer and a scene.
- Stories and meditations: `STORIES` and `MEDITATIONS` in `src/data/worlds.ts` (from the app). `src/components/GuidedCarousel.astro` is the endless carousel used twice on the home page (`#stories`, `#meditations`) (five copies of the cards; `bindCarousel` in `app.ts` recentres on the middle copy). Each card plays the story's first 100 s (`public/audio/story-<id>.{opus,m4a,flac}`, cut from the app's narration) over its bed (`ocean`, `ferry`, `train`); a meditation plays its first 100 s (`public/audio/meditation-<id>.*`) over `calm-pad`. A narration is a sound with `loop: false`: it plays once and the mix stops after a 4 s fade. Covers are the app's 3:4 journey plates in `src/assets/stories/`. To add a story: its plate, its excerpt in three formats, an entry in `STORIES` and `SOUNDS`.
- Library pages, for search and AI assistants: `/sounds/<slug>/` (one per sound people search for, words in `src/data/library.ts`, mix `sound-<slug>` in `SOUND_MIXES` in `worlds.ts`, art from the app's tiles in `src/assets/tiles/`), `/stories/<id>/` and `/meditations/<id>/` (words in `src/data/guides.ts`, story openings and meditation scripts in `src/data/scripts.json`, copied from the app's `scripts/stories` and `scripts/meditations`), `/guides/<slug>/` (`GUIDES` in `guides.ts`: short answer first, honest about the research), `/about/`, and hubs for each. Structured data comes from `src/data/schema.ts`; `/llms.txt` (`src/pages/llms.txt.ts`) lists all of it. To add a sound page: its loop in `public/audio/` (three formats), a `SOUNDS` entry, a `soundMix(...)` line and a `SOUND_PAGES` entry. `test/seo.mjs` (in `npm test`) fails on long titles, missing previews or structured data, thin library pages (under 450 words) and an incomplete `llms.txt`; `node test/library-shots.mjs` (with a server running) renders the library pages at both sizes and checks that play works.
- `/mix/` (`src/pages/mix.astro`): the landing page for a mix shared from the app (`?shared=rain:75,fire:70&w=rainy-cabin&n=My%20cabin`, made by the app's `src/audio/share.ts`). An inline script reads the link before first paint (name as text only, the world's picture, the levels), the page script hands the playable layers to the engine as `SHARED_MIX` (`worlds.ts`), and the App Store links carry `ct=share` (`APP_STORE_SHARE_URL`). App sound ids and which ones the site can play: `src/data/app-sounds.ts`. `noindex` and left out of the sitemap. `node test/mix.mjs` (with a server running) renders good and broken links at both sizes and checks play and pause.
- `src/data/site.ts`: navigation, home page rows and presets, and the FAQ (which also feeds the FAQPage structured data).
- `src/layouts/Base.astro`: shared head (self-hosted fonts, canonical, social tags), header, menu, footer, icon sprite and player dock. It turns on Astro's client router, so moving between pages never reloads the window and **the sound keeps playing**.
- `src/scripts/engine.ts`: the Web Audio engine (format chain, iPhone unlock and silent-switch keep-alive, sleep timer, meter). Loaded once per visit.
- `src/scripts/app.ts`: binds whatever page is showing after every page change: play buttons, world links (a plain click starts the world and opens its page), mixers, the dock, the night story, the hero video. Loads the two modules below only when motion is allowed.
- `src/scripts/motion.ts`: scroll parallax, spring lifts, magnetic buttons, built on [Motion](https://motion.dev).
- `src/scripts/ambience.ts`: the living scenes on canvas (rain, drops on the window glass, snow, embers, fireflies, leaves, spray, lightning, firelight). Each effect idles softly and grows with its own fader and the live loudness.
- `src/components/`: header, footer, dock, mixer, get-the-app, `Scene` (scene pictures as AVIF and WebP with a placeholder colour), `IconSprite` and `Icon` (Phosphor icons, light weight).
- `src/styles/site.css`: the whole stylesheet (bundled and fingerprinted by Astro).
- `public/`: copied to the site unchanged: `audio/`, `img/` (hero and app screenshots), `video/`, `favicon.png`, `CNAME`, `robots.txt`, and the unlisted motion lab in `lab/motion/`.
- A sitemap (`/sitemap-index.xml`) is generated on every build; the lab is left out of it and disallowed in `robots.txt`.

Media notes:

- `src/assets/scenes/`: the scene pictures Astro resizes: the eight playable worlds upscaled to 4K on Higgsfield then saved at 2560 px, the other scenes at 1344 px. Masters in `~/faceless/generations/` (`sleepmoore_web_<id>_4k.png`). `public/img/hero-cabin-*.webp` is the responsive hero with a portrait crop for phones; `public/img/app/` holds real app screenshots captured from the Expo web build with `test/app-shots.mjs`. Masters are in `~/faceless/generations/`.
- `public/video/`: a 5 s seamless hero loop (Kling image-to-video from the hero still, tail crossfaded into the head with ffmpeg xfade); loaded only on desktop without reduced motion or data saver.
- `public/audio/`: made from the app's loops with `scripts/make-loop.py --length 30 --out ...` in the app repo, then `ffmpeg -c:a libopus -b:a 56k`. Every world in `site.js` needs its sounds in Opus, FLAC and AAC (`.m4a`).

## Admin: App section (App Store Connect)

`/admin/#appstore` shows TestFlight data: beta review status, the public link, website click to install, daily usage, builds with expiry, tester counts (never names) and feedback with screenshots. The `asc-sync` edge function (`supabase/functions/asc-sync/`) signs in to Apple with an App Store Connect API key, reads the TestFlight endpoints and stores the result through `public.appstore_save` into the private `appstore` schema (migration `*_appstore_testflight.sql`); screenshots go to the private `appstore-feedback` bucket because Apple's links expire. pg_cron runs it every three hours (job `asc-sync`, secret in Vault as `asc_sync_secret`); admins can also press Sync now. Key setup: create a Team Key in App Store Connect (Users and Access > Integrations), then `npx supabase secrets set ASC_KEY_ID=... ASC_ISSUER_ID=...` and `npx supabase secrets set ASC_PRIVATE_KEY="$(cat AuthKey_XXXX.p8)"`. Deploy with `npx supabase functions deploy asc-sync --no-verify-jwt` (the function checks callers itself). `node test/admin-app.mjs` (with a server on dist/) renders the section from fixtures at both sizes and checks Sync now.

## Commands

```bash
npm install          # Astro, html-validate, puppeteer-core (uses the local Chrome)
npm run dev          # live-reloading dev server on http://localhost:8080
npm test             # build to dist/, then link, asset, sitemap and markup checks + HTML validation
npm run serve        # serve the built dist/ on http://localhost:8080
npm run test:visual  # with `npm run serve` running: desktop and phone renders into test/screens/, fails on overflow or console errors
npm run test:journey # with `npm run serve` running: play at home, tap into a world, check the sound never stopped, dock, faders, back home
node test/stories.mjs # with `npm run serve` running: the story carousel loops both ways, arrows and keys move it, openings play over their beds
npm run check        # Astro and TypeScript diagnostics
node test/app-shots.mjs  # re-capture the app screens; needs `npx expo start --web --port 8091` running in the app repo
```

## Publishing

Pushing to `main` runs `.github/workflows/deploy.yml`: it installs, runs `npm test` (which builds the site), and publishes `dist/` to GitHub Pages. If a check fails, nothing is published. The repository's Pages source must be set to "GitHub Actions" (Settings > Pages).

Astro 7 needs Node 22.23.4 or newer (this PC has 22.23.5; CI uses Node 24). `compressHTML: true` in `astro.config.mjs` keeps HTML whitespace rules; Astro 7's default would glue inline text to links.

Lighthouse (local, 18 Nov 2026, after the move to Astro): desktop and mobile both 100 / 100 / 100 / 100.

## Admin and visitor analytics

`https://sleepmoore.app/admin/` is a private dashboard (not linked, `noindex`, left out of the sitemap): overview with trend chart and period comparison, live visitors, individual visits with their page-by-page journey, pages, sources and campaigns, audience, clicks and goals, sounds played, and real-visitor speed (Core Web Vitals). Every row filters the whole dashboard; tables export to CSV.

- **Tracker**: `src/scripts/pulse.ts`, loaded when the page is idle. Cookieless; nothing is stored on the visitor's device. Off on localhost (add `?track=1`), in automated browsers, and in any browser where the admin's "Don't count my visits" is on.
- **Collector**: Supabase edge function `supabase/functions/pulse` (project `SleepMoore`, ref `texlatkkshmbyojkjbnc`). Filters bots, groups referrers into channels, maps the time zone to a country (`tz.json` from IANA `zone.tab`), and hands the batch to `public.pulse_ingest`, which hashes IP + browser with a salt that is deleted every day. No IP is stored.
- **Data**: private `analytics` schema (`sessions`, `events`); `supabase/migrations/`. The admin page reads only through `public.admin_report`, `admin_live` and `admin_visits`, which check `analytics.admins`.
- **Sign-in**: Supabase email + password; public sign-ups are off (`supabase/config.toml`). To add another admin, create the user in the Supabase dashboard (Authentication > Users) and run `insert into analytics.admins (user_id) select id from auth.users where email = '...';`.
- **Deploy changes**: `supabase functions deploy pulse --no-verify-jwt`, `supabase db push` for new migrations, `supabase config push` for auth settings. Careful: in `config.toml`, `[auth.email] enable_signup = false` switches off password sign-in entirely; sign-ups are controlled by `[auth] enable_signup`.
