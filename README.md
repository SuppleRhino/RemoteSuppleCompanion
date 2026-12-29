# Supple Companion Client

Supple Companion Client is the companion app for World of Warcraft: Forever. It has reference pages, a character planner and per-character plans, and syncs shared app data through HostSuppleCompanion on a local network. It replaces the older standalone Supple Companion app (archived).

The apps and host split works like this:

- `SuppleCompanionClient` is this repo. It builds the Windows and Android client. Each build works offline from a local cache and syncs with the host when it can reach it.
- `HostSuppleCompanion` is the Windows host service and installer that stores one shared data file on a machine that is always on.

## Features

- The Settings page has a Host Connection section with Host URL, Token, Test Connection, Save and Sync, Sync Now, Save to Host and Upload App-Data controls, plus the armory character import.
- Settings also has a **Hide server and remote functions** button. It stores the choice on this device and hides the Host Connection card, sync status pill and Home Sync Now button; Game Setup and Pull All from Game stay visible. Press **Show server and remote features** to bring them back.
- Settings has an **Add-on and Game Sync** section (Classic and Modern) with the WoW Forever folder picker, **Install Addon** button, the shared Game Setup status, and install / Save & Reload / pull instructions.
- The home page shows all tracked characters at the top with **Game Setup**, **Pull All from Game** and Sync Now buttons in the header. Game Setup opens the same WoW folder / Install Addon panel as the character page. Pull All from Game reads every tracked character's add-on snapshot in one pass (level, gold, professions, talents and crafting materials) and saves the updates together, then syncs them to the host. The Tracked page is a focused roster grouped by faction where you can open any character plan.
- Gold from the add-on is stored as copper (`money`). The shared pull mapping accepts numeric strings and `{ gold, silver, copper }` objects too, and never overwrites an existing currency when a snapshot has no gold value.
- Add-on v0.1.4 debounces its timer so later events (such as entering the world after the loading screen) are not dropped, refreshes shortly after entering the world, and omits `money` (keeping the previous saved gold) when `GetMoney()` does not return a valid number.
- Every page shows a sync pill in the top navigation: Synced, Pending, Offline, Conflict or Local only. The pill links to Host Connection on the Settings page and its tooltip shows the last sync time or error.
- Character writes go to a local cache first. Sync with the host runs on app start, after edits and from Sync Now. **Save to Host** always pushes this device's local document to the host (merged with the host copy), even if the pending flag was lost.
- The cache and host data use the same JSON document, with `updatedAt` stamps on changed characters and tombstones for deletes. Sync keeps the last synced document as a base: a change made on only one side always wins, even if that device's clock is behind. If both sides changed the same character since the base, the newer change is kept, the pill changes to Conflict and a dismissible notice names the character. Tombstones older than 30 days are removed during merge.
- The build has its own product name, executable name and app identifier, `gg.wowforever.companion.remote`.
- Connection details stay in `app-data/remote-config.json` and are never written into the shared data file.

The races page, planner, talent planner, armory import, professions, crafting calculator, checklist and notes are all part of the client.

## Host setup

Install the HostSuppleCompanion installer from the `HostSuppleCompanion` releases page on the Windows machine that stays on. Setup creates the Windows service, opens TCP port 47832 on private and domain networks and writes `connection.txt` to `C:\ProgramData\SuppleCompanionHost`.

Open `connection.txt` and note two values:

- `URL`, such as `http://192.168.1.50:47832`
- `Token`, a generated code used as a bearer token

The host stores its data in `C:\ProgramData\SuppleCompanionHost\companion-data.json`. Run the host installer, service and API from the `HostSuppleCompanion` repo.

## Connect the app to the host

Open Supple Companion Client and find the Host Connection section on the Settings page.

1. Enter the host URL from `connection.txt`.
2. Enter the token.
3. Press Test Connection to check the host and token.
4. Press Save and Sync.

The app saves the URL and token locally and starts syncing. When both devices point at the same host, changes on one device reach the other after the next sync. When the host is unreachable, changes stay in the local cache and upload later. The host service only runs on the local network and the token is the only access check, so do not forward its port from the internet.

## Upload existing app-data

To seed the host from an existing Supple Companion install, open the Host Connection section and find **Set up the host from an existing app-data folder**.

1. Press Choose companion-data.json and pick `app-data\companion-data.json` from the old install.
2. Press Upload App-Data.

The app sends the file to the host import endpoint, merges it with any data already on the host by timestamp, updates the local cache and shows the character count. If the host file is empty, the uploaded data becomes the host data. If the old install is older than `0.3.0`, open the updated Supple Companion from that folder once so the old browser storage is migrated to `companion-data.json` first.

## Android

The Android app uses the same Host Connection screen and shared data flow. The host URL needs the host's LAN address, for example `http://192.168.50.50:47832`. App data and the host token stay in the app's private storage.

Android 17 and newer ask for nearby devices permission on first launch. This is the local network permission needed to reach the host. Allow it so sync can connect to the host on the local network.

Install the APK from a release with the Android package name `gg.wowforever.companion.remote`. Release APKs are signed with the dedicated `supple-companion-release.jks` key, not the Android debug key. Keep that keystore and its password file outside the repo and back them up off this PC. Android refuses updates signed with a different key, so a lost keystore means existing installs cannot be updated in place.

Debug-signed builds up to v0.4.5 cannot update over a release-signed build. Before moving to a release-signed APK, open the old app, upload app data to the host or export the character data, uninstall the old app once, then install the release APK and reconnect to the host. After that, release builds signed with the same keystore update over each other.

To build the Android APK, install Android Studio, the Android SDK Platform 37, Build-Tools 36.0.0 and NDK 29.0.14206865, set `JAVA_HOME`, `ANDROID_HOME` and `NDK_HOME`, add the four Rust Android targets and run `npm ci`. Then set the release signing variables and run the build script:

```powershell
$env:SUPPLE_ANDROID_KEYSTORE = "C:\path\outside\repo\supple-companion-release.jks"
$env:SUPPLE_ANDROID_KEY_ALIAS = "supple-companion"
$env:SUPPLE_ANDROID_KEYSTORE_PASSWORD = "your store password"
$env:SUPPLE_ANDROID_KEY_PASSWORD = "your key password"
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-android-release.ps1
```

`scripts\build-android-release.ps1` runs `tauri android build`, aligns the APK with `zipalign`, signs it with `apksigner` using the release keystore environment variables, and verifies the signature. Pass `-SkipBuild` to re-sign an APK that was already built.

Back up the keystore and password file together to at least one place off this PC, such as a password manager attachment or offline drive. Do not commit the keystore or passwords. The repo ignores `*.jks`, `*.keystore` and signing property files as an extra guard.

## Requirements

Windows build:

- Windows 10 or 11 with the WebView2 runtime
- Rust with the MSVC toolchain from rustup
- Visual Studio Build Tools with the Desktop development with C++ workload

Android build:

- Android Studio with SDK Platform 37, Build-Tools 36.0.0, NDK 29.0.14206865 and platform-tools
- Rust Android targets `aarch64-linux-android`, `armv7-linux-androideabi`, `i686-linux-android` and `x86_64-linux-android`
- Tauri 2 CLI

Node is not needed for the Windows build.

## Run from source

```powershell
cd src-tauri
cargo run
```

The first build downloads the Tauri crates and can take several minutes.

## Build the portable executable

```powershell
cd src-tauri
cargo build --release
```

The build writes `src-tauri/target/release/remote-supple-companion.exe`. Copy or rename that file to `Supple Companion Client.exe`. The `dist/` folder is ignored by git. Built executables and Android packages are attached to GitHub releases.

## Game data addon

The `addon/SuppleCompanionBridge` folder holds a WoW Forever addon that saves local character data. On Windows, press **Install Addon** in **Add-on and Game Sync** on the Settings page, or open **Game Setup** on the Home header or a character plan; choose your WoW Forever folder and press **Install Addon**. The app copies `SuppleCompanionBridge` into `Interface\AddOns\`. Restart WoW Forever and enable **Supple Companion Bridge** at character select. You can also copy the folder by hand when the game is installed in a custom location.

The addon records gold, bag and bank item totals, equipped items, profession skills and talents. It has no network calls or background automation. WoW writes addon data when the UI reloads or the character logs out, so run `/reload` in game or log out after changes. It also adds a small draggable **Save & Reload** button on screen (position remembered between sessions): click it to refresh the current character's snapshot, save it, and reload the UI so WoW writes SavedVariables immediately. Professions are read with `GetProfessions()` / `GetProfessionInfo()`, and class talents use WoW Forever's `C_ClassTalents` / `C_Traits` API because the classic talent calls are not present on this client. Learned talents are saved as a flat `talentNodes` list and mapped by name into the character class's trees in the app.

On a Windows client running on the same PC as the game, **Pull from Game** on the character plan reads the latest `SuppleCompanionBridge.lua` file and updates level, currency, professions and matching crafting material Owned counts. The Android app does not show this button because it cannot read the game's local files. Normal Sync Now or automatic sync sends the pulled data to the host for Android to pick up.

A pull reads the last save written by WoW. If the values are not current, run `/reload` or log out in game and pull again.

The addon saves the character's full first and last name so it matches armory imports and planner records. Pull from Game also accepts older snapshots that contain only the first name. It writes an account-wide SavedVariables file at `WTF\Account\<account>\SavedVariables\SuppleCompanionBridge.lua`; per-character folders such as `WTF\Account\<account>\<realm>\First-Last\SavedVariables` are not used by this addon. Restart WoW Forever after installing or updating the addon, enable it at character select, log in, then run `/reload` or log out before pulling.

To compare the app's expected characters with the addon files on a Windows PC, run:

```powershell
node scripts\diagnose-game-data.mjs --app-data "C:\path\to\app-data"
```

The script lists the installed addon version, WoW character folders, expected SavedVariables file, every addon snapshot found and the name matches. Pass `--wow` to point at a custom WoW folder or `--json` for machine-readable output.

## Storage

On Windows the local cache lives in `app-data/companion-data-cache.json` next to the executable. On Android it lives in the app's private data folder. It holds the cached document, the last synced base document, the last host revision, a pending flag and the last sync status. The host URL and token are kept in `remote-config.json` in the same local folder. Nothing is written to `%APPDATA%` on Windows. The portable `app-data` override is turned off on Android because mobile apps have no writable folder next to the executable.

On first run, existing `wowforever.characters.v1` localStorage data is moved into the local cache. The host keeps the authoritative copy in `companion-data.json`, using a wrapper with `revision`, `updatedAt` and `document`. The app reads and writes the host through these endpoints:

- `GET /api/v1/ping` checks the service and token.
- `GET /api/v1/store` returns the host wrapper.
- `PUT /api/v1/store` writes a document with `baseRevision` and returns HTTP 409 with the current wrapper when the revision does not match.
- `POST /api/v1/import` accepts an existing `companion-data.json` file and imports its document with the same revision check.

## Pages

- `web/index.html` is the home page with tracked characters grouped by Alliance and Horde, plus Game Setup, Pull All from Game and Sync Now buttons in the header.
- `web/settings.html` holds Host Connection, the hide-remote-features toggle, armory character import, the Add-on and Game Sync section and app data notes.
- `web/races.html` lists the nine races, their factions, available classes, racial abilities and the class and race matrix.
- `web/planner.html` builds a character from faction, race, class, role, name and two professions.
- `web/character.html` holds the plan for one saved character. Open it from a character tile or with `character.html?id=<characterId>`.

All links and asset paths in `web/` are relative.

## Themes

Classic WoW is the default look. The **Classic / Modern** switch in the top bar opens the modern Supper Club theme, and **Light / Dark** appears beside it while Modern is selected. The choice is saved per device in `localStorage` (`supple.theme`, `supple.mode`) and follows you across pages, including on Android. The Settings toggle for hiding server and remote functions is stored in `supple.hideRemote` and applies to every page (`html[data-hide-remote="true"]` hides anything marked `data-remote-feature`).

Classic keeps the warcraftcn frames, plaques, buttons, icons and LifeCraft lettering. Modern styles live in `web/assets/modern.css` behind `html[data-theme="modern"]`, and its fonts (Newsreader, Familjen Grotesk, DM Mono) are self-hosted in `web/assets/fonts/` so the pages still work offline. On narrow screens the top bar scrolls sideways to reach the appearance switch.

## Character features

Each character can be marked Planned or Created. Created characters have a level from 1 to 60. Talent points start at level 10 and increase by one per level, so a level 20 character has 11 points and a level 60 character has 51.

Each character record holds status, level, gender, current talents, a Level 60 talent plan, profession skills, a crafting calculator, checklist and notes. The Level 60 planner records one press per planned level and shows progress plus a next talent strip at the top of the talent planner. The craft calculator pulls recipe data from warcraftforever.com. The armory import and Refresh Character buttons read character pages from wowforeverdata.com. Edit Character changes name, gender, faction, race, class and role. Delete Character removes the record and adds a tombstone for sync.

## Project layout

```text
web/                     static UI, no build step
  index.html             home page and Host Connection
  races.html             races and factions reference
  planner.html           character builder
  character.html         per-character plan
  assets/store.js        shared cache, save queue and sync calls
  assets/                CSS, JavaScript, art, icons, fonts and game data
src-tauri/               Tauri 2 shell in Rust for Windows and Android
  src/lib.rs             commands and app setup
  src/remote.rs          host HTTP client, cache, merge rules and app-data upload
  src/game_data.rs       SavedVariables lookup and Lua data parser
  src/main.rs            entry point
  tauri.conf.json        window and portable storage settings
  gen/android/           Android Studio project and manifest settings
  icons/                 app icons
addon/SuppleCompanionBridge/  WoW Forever addon for gold and inventory data
```

## Checks

Run `npm ci` once, then use these checks:

```powershell
$env:SMOKE_CHANNEL = "chrome"
npm run test:smoke
cargo test --manifest-path src-tauri\Cargo.toml
cargo build --release --manifest-path src-tauri\Cargo.toml
```

`test:smoke` starts a local static server and checks the home tile, level `+1`, craft add item, Game Setup panel, Classic as the default, the Modern Light/Dark switch with self-hosted fonts and persistence, mobile navigation targets, mobile page fit and browser errors. `SMOKE_CHANNEL=chrome` uses an installed Chrome; on CI the workflow runs `npx playwright install --with-deps chromium` and leaves the variable unset. GitHub Actions runs the smoke test, Rust tests and a Windows release build. A separate CI job builds an unsigned Android APK with the same Tauri command used locally.

## Repository layout

This is the single client repo (`SuppleCompanionClient`); it builds for Windows and Android. The older standalone `SuppleCompanion` repo is archived. Host sync code lives in `src-tauri/src/remote.rs` and `web/assets/store.js`, and the Host Connection UI is on the Settings page.

## Network calls

The web pages do not load third party scripts. Rust commands in `src-tauri` make outbound requests:

- `fetch_wowforeverdata` reads armory search results and armory pages from `wowforeverdata.com`.
- `fetch_warcraftforever` reads recipe and item records from `warcraftforever.com`.
- `fetch_avatar_data_url` downloads a character avatar from `render.worldofwarcraft.com` and returns a data URL for offline use.
- Host sync commands read and write the HostSuppleCompanion HTTP API on the local network.

## References and credits

Unofficial personal fan project. World of Warcraft and WoW: Forever names, icons and artwork belong to Blizzard Entertainment.

| Source | What it supplied |
| --- | --- |
| [TheOrcDev/warcraftcn-ui](https://github.com/TheOrcDev/warcraftcn-ui) | Frame, plaque, button and surface art, plus the 9-slice layout approach |
| [Newsreader](https://fonts.google.com/specimen/Newsreader), [Familjen Grotesk](https://fonts.google.com/specimen/Familjen+Grotesk), [DM Mono](https://fonts.google.com/specimen/DM+Mono) | Modern theme display, UI and data fonts, self-hosted under the SIL Open Font License |
| [wowforever.gg races page](https://wowforever.gg/en/races/) | Race, faction and class data, dated 30 October 2026 |
| [Wowhead Forever profession guide](https://www.wowhead.com/forever/guide/wow-forever-profession-pairings-by-class-35082) | Leveling profession pairs by class |
| [talentsforever.com](https://talentsforever.com) | Talent trees, rank text and icons, CC BY 4.0, data export dated 21 December 2026 | |
| [wowforeverdata.com](https://wowforeverdata.com) | Armory search, character pages, profession values, talent points, realm labels and avatar URLs |
| [warcraftforever.com](https://warcraftforever.com) | Recipe, reagent and item data from its public data API |
| [Warcraft Tavern Forever races guide](https://www.warcrafttavern.com/forever/guides/races/) | Male and female race portrait images |
| [Blizzard render service](https://render.worldofwarcraft.com) | Character avatar images |
| [LifeCraft on DaFont](https://www.dafont.com/lifecraft.font) | Wordmark font, by Eliot Truelove |
| [wowforever.one art page](https://wowforever.one/art) | Reference for the official WoW: Forever logo artwork |
| Google Fonts | Bundled font files in `web/assets/fonts.css` |
