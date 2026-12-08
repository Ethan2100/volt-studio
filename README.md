# Volt Studio

A desktop editor for the **Volt** language. Write Volt once, and the first line decides what it becomes:

| First line | Becomes | Button |
|---|---|---|
| `#c++` | Arduino C++ | Upload |
| `#micropython` | MicroPython for ESP32 / Pico | Upload |
| `#python` | Python script | Run |
| `#ruby` | Ruby script | Run |
| `#js` | JavaScript (Node.js) | Run |
| `#html` | Web page (HTML + CSS + JS) | Preview |

It also drives servos, stepper motors (28BYJ-48), buttons, LEDs, buzzers and sensors on Arduino boards.

## Download

**[Download the latest Windows installer](https://github.com/Ethan2100/volt-studio/releases/latest)**

Open the link, then download **Volt Studio Setup `<version>`.exe** from the release assets. If no release is published yet, use the **Actions → Build and release** workflow described below; it will publish the installer here automatically.

## Install

1. Run **Volt Studio Setup `<version>`.exe** (the file you downloaded).
2. If Windows shows "Windows protected your PC", click **More info → Run anyway** (the app isn't code-signed).
3. Click through the installer. You can choose a desktop shortcut and whether `.volt` files open in Volt Studio.

It installs just for you (no admin password needed) into `%LOCALAPPDATA%\Programs\Volt Studio`, and adds Volt Studio to the Start menu.

**Updating:** run a newer Setup file; it replaces the old version and keeps your settings.
**Uninstalling:** Settings → Apps → Volt Studio → Uninstall. Your `.volt` programs are never deleted.

## Uploading to a board

- **Arduino (`#c++`)**: install the **Arduino IDE 2** from arduino.cc. Volt Studio finds the `arduino-cli` inside it automatically. Check with **Tools → Upload Setup Check**.
- **ESP32 / Pico (`#python`)**: install MicroPython on the board once (Thonny: *Tools → Options → Interpreter → Install or update MicroPython*). Volt Studio does the rest.

## Running scripts

- **JavaScript** runs straight away (Volt Studio has Node.js built in).
- **Python** needs Python from python.org (tick "Add python.exe to PATH").
- **Ruby** needs Ruby from rubyinstaller.org.
- **HTML** pages open in a preview window; Sketch → Open Page in Browser opens them in your normal browser.

## Building websites

An `#html` program can be a complete small website in one file: pages with a menu, forms (text boxes, choices, tick boxes, sliders), Yes/No popups, pictures, rows and cards, and a three-colour brand theme. Back and Forward work, and the finished `index.html` opens straight in Chrome or uploads to any host. See [Websites: pages, menus and forms](docs/REFERENCE.md#websites-pages-menus-and-forms).

```volt
#html
theme "#E8D9BF", "#2B1B12", "#B23A48"
title "Cuppa Joy"
menu "Home", "Order"
let coffee = "Mocha"
page "Home" {
  button "Buy a coffee" { go "Order" }
}
page "Order" {
  choose coffee "Coffee" from ["Cappuccino", "Mocha", "Americano"]
  button "Place order" {
    if confirm "Order a " + coffee + "?" { tell "Coming right up." }
  }
}
```

Three example sites come with Volt Studio (open them from the **Examples** tab):

| Example | What it shows |
|---|---|
| [Cuppa Joy](examples/cuppa-joy/cuppa_joy.volt) | A coffee shop: menu with drawings, build-your-coffee order page with a live price, Yes/No confirm, customer details with tip and payment choice, a receipt, and a PIN-locked staff page for marking orders ready |
| [Shelf Life](examples/shelf-life/shelf_life.volt) | A second-hand bookshop: search as you type, filter by shelf, a reading list saved in the browser, and a hold-a-book form |
| [Pixel Jam](examples/pixel-jam/pixel_jam.volt) | A weekend game jam: a live countdown, the schedule, team sign-up with checks, and the list of teams |

These sites have no server, so anything saved stays in that one browser. That's fine for demos and personal lists; real orders or staff logins need a backend.

## Editing, files and debugging

- **Code intelligence:** completions pop up as you type, with each command's signature; hover a command for its docs (taken from the [Reference](docs/REFERENCE.md)); a signature hint shows while you type arguments; **F12** or **Ctrl+click** jumps to where a name is defined (in this file, another open file, or anywhere in the project); **Ctrl+Shift+O** lists this file's functions, variables and types.
- **Project files:** the project tree shows folders; **＋** makes a new `.volt` file (type `Scripts/enemies/boss` and the folders are created). Right-click a file to rename or move it (its `import` lines and any UI Maker / World Studio buttons that run it are updated for you), duplicate it, copy its path, reveal it in your file manager, or move it to the trash. **Ctrl+P** jumps to a file; **Ctrl+Shift+F** searches every `.volt` file in the project.
- **Debugger (#html pages and games):** click a line number (or press **F9**) to set a breakpoint, then press **F6** or the bug button. The program pauses at breakpoints - in imported files too - and the **Debug** tab shows that function's variables, the top-level variables and the call stack. **F8** continues, **F10** steps over, **F11** steps into, **Shift+F11** steps out, **Pause** stops at the next line, and a crash is shown on the Volt line where it happened.

## Hybrid game-engine roadmap

Volt Studio combines visual authoring tools with the Volt language. See the [engine roadmap](docs/ENGINE_ROADMAP.md) for model/animation, audio, VFX, world-building, and gameplay-system phases, plus the free-asset licensing policy. The [asset workflow](docs/ASSETS.md) explains supported GLB models, embedded animations, images, and audio.

## World Studio

Watch the [captioned World Studio introduction](docs/world-studio-intro.webm) and read its [full code walkthrough and transcript](docs/world-studio-intro-transcript.md).

## Run from the source code

You need Node.js (you already have it).

```
npm install
npm start
```

## Making a release

On GitHub: **Actions → Build and release → Run workflow**, type the new version, and GitHub builds and publishes the installer. Details in [RELEASING.md](RELEASING.md).

## Build the installer yourself (on Windows)

Install NSIS from nsis.sourceforge.io, then:

```
npm install
npm run installer
```

This creates `dist\Volt Studio Setup <version>.exe` using `installer/installer.nsi`.

## Project layout

| Path | What it is |
|---|---|
| `compiler/volt.js` | The Volt compiler (also works alone: `node compiler/volt.js file.volt`) |
| `main.js` | The app's main process: files, compiling, uploading, serial port |
| `preload.js` | The safe bridge between the page and the main process |
| `lib/micropython.js` | Sends `main.py` to MicroPython boards over USB |
| `renderer/` | The editor page: `index.html`, `styles.css`, `renderer.js`, `volt-mode.js` (syntax colours) |
| `plugins/` | Built-in plugins and integrations |
| `examples/` | Example programs shown in the Examples tab |
| `docs/REFERENCE.md` | The full Volt reference (also shown in the app's Reference tab) |
| `docs/ASSETS.md` | Project asset import formats, previews, and known limitations |
| `installer/` | The Windows installer script, icon and pictures |
| `test/` | Scripts used to test the app with fake boards |
| `.github/workflows/release.yml` | Builds the installer on GitHub and publishes a release (see `RELEASING.md`) |


## Unified World Studio

Start with the [beginner game workflow](docs/BEGINNER_GAME_WORKFLOW.md) for a simple step-by-step guide to building your first game.

**World Studio is the home for the whole game.** Use the **Game** button inside World Studio to create and edit abilities, items, NPCs, HUD elements, quests, progression, enemy behaviour, loot tables, player stats, status effects, save fields, checkpoints and interactions. Definitions are stored in the project-wide `volt-game-data.json` database and linked into the World Studio hierarchy. Changes autosave to the open project; use **Save game** to save the scene and shared game data together.

The older Gameplay Studio and RPG Studio panels are retained in the source for compatibility but are hidden from the main panel list to avoid duplicate workflows. Existing examples and `.skillset.json` assets remain usable as reference assets.

- [World Studio](plugins/world-studio/index.html)
- [UI Maker](plugins/ui-maker/index.html) - a Figma-style panel with a **Game / Website** switch (Game: the UI floats above the game canvas, the HUD lets clicks through while buttons and popup screens catch them, and prompts/dialogue are available; Website: screens become sections of the page or popup overlays, with Desktop/Laptop/Tablet/Mobile sizes, "Open a link" buttons and a "Save & open .html" export that runs as a plain web page in Chrome or any browser), with a segmented toolbar, tabbed screens and clearly-labelled Layers/Presets/Properties sections, for a game's HTML UI/HUD: place boxes, buttons, shapes (circle, triangle, diamond, pentagon, hexagon, star), images and videos (each with volume, mute, loop, autoplay and player-controls settings) across multiple screens (a HUD, a pause menu, an inventory...) that fade/slide/zoom/pop/blur/wipe in and out when shown or hidden, position them in % or pixels, pin pieces to a corner/edge/centre and keep their pixel size or proportions on other screen shapes, style their text (font, weight, italic, alignment, line height, letter spacing, a text outline for HUD legibility, drop/glow shadow), give buttons hover colours and a press-down effect, add tooltips/alt text/accessible labels/heading roles (plus page title and description for websites), lock pieces, duplicate/copy/paste/nudge from the keyboard, fill any piece with a solid colour, a 2-or-3-stop linear/radial gradient a holographic shimmer/glitch background, or an animated shader-style fill - plasma swirl, CRT scanlines, aurora wave (or make it invisible with one click), add a border, dial in opacity/rotation/blur and a shadow preset, add a float/pulse-glow/steam-rising/pour-fill (coffee-pour-style) animation that plays on a loop, on hover, on click or when scrolled into view, align and evenly distribute a multi-selection, snap pieces to each other while dragging, group/ungroup pieces so they move and select as one, save any piece's whole look as a named, reusable preset, reorder layers, undo/redo every change, and generate code for them: a button's click can also fire a VFX effect (burst, ring, glow, sparkle, confetti, shake, flash) when the project's VFX library is present. "Insert into game" writes real Volt source into your game file, while "Copy code" instead copies plain, self-contained JavaScript that works dropped straight into a `<script>` tag on any ordinary HTML page (a button gets its own script file, or can show/hide/toggle another screen directly; an imported picture or video is saved into the project's Assets folder and embedded in the game). It also covers in-game HUD/gameplay pieces, not just menus: an interaction Prompt (key glyph + label, e.g. "E: Open door"), a Dialogue/notification box (speaker + body text, auto-hide, typewriter text that waits for the player so `await voltShowDialogue(...)` paces a conversation), and a Tracker (text readout or progress bar) - each named and controllable live from any script (`voltShowPrompt`/`voltHidePrompt`/`voltTogglePrompt`, `voltShowDialogue`/`voltHideDialogue`, `voltNotify`, `voltSetTracker`); popup screens like a pause menu are keyboard- and controller-navigable (arrows/D-pad/stick + Enter/A) with a visible focus ring
- [Unified game project format](docs/UNIFIED_GAME_PROJECT.md)
- [Shadow Lifesteal playable example](examples/shadow-lifesteal/Shadow%20Lifesteal.volt)
- [Shadow Lifesteal skillset asset](examples/shadow-lifesteal/Shadow%20Lifesteal.skillset.json)
- [Editor feature catalog](docs/EDITOR_FEATURE_CATALOG.md)
