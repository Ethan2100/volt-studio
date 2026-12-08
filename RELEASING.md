# Making a new Volt Studio release

The installer and Volt language have independent version numbers.

For this release:
- **Volt Studio installer/application:** `1.11.0`
- **Volt language/compiler:** `3.7.0`

## Build and publish

1. Merge the prepared feature branch into `main` after reviewing the pull request and test results.
2. Open the repository's **Actions** tab.
3. Select **Build and release**, then **Run workflow**.
4. Set **installer_version** to `1.11.0`.
5. Set **volt_version** to `3.7.0`.
6. Add release notes and run the workflow.
7. Wait for the Windows build, the macOS build, tests, the compiler version check and installer packaging to finish.
8. Confirm the release has the Windows Setup EXE and the macOS DMG/ZIP attached before sharing it.

The workflow runs `npm ci` and `npm test` on both a Windows runner and a macOS runner in parallel, then:
- **Windows:** builds the application, packages it with NSIS into a Setup `.exe`.
- **macOS:** builds a universal (Intel + Apple Silicon) app, packaged as a `.dmg` and a `.zip`.

Both installers are then published together to the same GitHub Release. The workflow is not complete until its run is green and both release assets are visible.

Latest release link: https://github.com/Ethan2100/volt-studio/releases/latest

## Important

- The Windows installer is currently unsigned, so Windows SmartScreen may show a warning.
- The macOS app is currently unsigned and not notarized, so Gatekeeper will block a plain double-click the first time. Users need to right-click (or Control-click) the app in Applications and choose **Open**, then confirm, instead.
- Users should only run installers downloaded from the official Volt Studio repository's Releases page.
