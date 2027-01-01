# Cutting a release

GitHub Releases is where installers are downloaded:

<https://github.com/ID42Studio/hermes-bot/releases>

## Bump the version

Set the same version in all of these:

- `package.json` (`version`)
- `src-tauri/tauri.conf.json` (`version`)
- `src-tauri/Cargo.toml` (`[package] version`)

Android `versionName` is not a fourth copy. `src-tauri/gen/android/app/build.gradle.kts` reads `tauri.android.versionName`, and the Tauri CLI writes that from `tauri.conf.json` when it builds the APK. CI checks the tag, those three files, the generated property, and the APK's `versionName`. If they disagree, the build stops before it publishes.

Update `CHANGELOG.md` in the same commit. Each higher semver also raises the Android `versionCode` (for example `0.4.9` becomes `4009`). Android only replaces an install when the version code increases.

## Tag and push

On the commit you want to ship, usually after the version bump is on `main`:

```bash
git tag v0.4.9
git push origin v0.4.9
```

The tag must look like `vX.Y.Z` or `vX.Y.Z-rc.1`. A hyphen marks a prerelease, so it is not listed as the latest stable release. The Windows `.msi` is built for `X.Y.Z` and `X.Y.Z-<number>` (WiX only accepts a numeric fourth field). A tag such as `v0.4.9-rc.1` still publishes the setup `.exe` and the other installers, without an `.msi`.

CI then builds:

| File                                         | What it is                         |
| -------------------------------------------- | ---------------------------------- |
| `hermes-bot-<version>-linux-amd64.deb`       | Debian and Ubuntu                  |
| `hermes-bot-<version>-linux-amd64.AppImage`  | Linux, no package manager          |
| `hermes-bot-<version>-linux-amd64.rpm`       | Fedora and other RPM distributions |
| `hermes-bot-<version>-windows-x64-setup.exe` | Windows NSIS setup                 |
| `hermes-bot-<version>-windows-x64.msi`       | Windows MSI                        |
| `hermes-bot-<version>-android-arm64.apk`     | Android arm64, sideload            |

When the updater key is set (see [Automatic updates](#automatic-updates)), the release also gets a `.sig` next to each Linux and Windows installer and a `latest.json` file.

Pull requests run only the `check` job (versions, lint, format, typecheck, tests, `cargo fmt`, `clippy`, and `cargo test`). A push to `dev` also builds the Android APK. A push to `main` builds the Linux `.deb` and AppImage, the Windows setup `.exe` and the Android APK. CI adds the `.rpm` and, when supported, the `.msi` only when publishing a tag. A new push to a pull request cancels that pull request's run that is still going.

## Installed-app smoke test

The Linux and Windows jobs test the package they just built before uploading it. Linux installs the `.deb` with apt and runs it under Xvfb with a throwaway GNOME keyring (`scripts/with-test-keyring.sh`). Windows runs the setup `.exe` with `/S` and starts the app from `%LOCALAPPDATA%\Hermes Bot`.

`scripts/smoke-installed-app.mjs` starts the mock gateway and launches the app with `HERMES_BOT_SMOKE=<report path>`. The app signs in through `credentials_save`, reads the sign-in back, opens the gateway and waits for `gateway.ready`. Rust then checks that the secret is in the system keychain, not in the private-file fallback, removes the test connection, writes the report and exits. The app gives up after 120 seconds (`HERMES_BOT_SMOKE_TIMEOUT_SECS`) with a failed report. Without `HERMES_BOT_SMOKE` the app skips all of this.

To run it on your machine against an installed app:

```bash
node scripts/smoke-installed-app.mjs /usr/bin/hermes-bot
```

It adds a connection to the mock, makes it active and removes it at the end, so afterwards no connection is active. Run it under a test user, and on Linux inside `xvfb-run -a scripts/with-test-keyring.sh` to keep it off your own keyring.

## macOS

We build the macOS app on a Mac Mini outside GitHub Actions. The `release` job does not upload the `.dmg` or add a macOS update to `latest.json`. GitHub CI no longer needs Apple signing or notarization secrets.

## Automatic updates

On Linux and Windows, the app looks for a new version 20 seconds after it opens and then every six hours. When there is one, a card in the sidebar offers **Update**, **What's new** and **Later** (hides that version for a day). **Update** downloads the file, checks its signature, installs it and offers **Restart now**. About Hermes Bot has an **Updates** row with a **Check for updates** button. A check that fails, for example offline, says so only in About. Android is not covered: the APK is still installed by hand.

The app reads `https://github.com/ID42Studio/hermes-bot/releases/latest/download/latest.json`. GitHub serves that file from the newest stable release, so a prerelease (`vX.Y.Z-rc.1`) is never offered. The app installs the same kind of package it was installed from:

| Installed from       | Update                                                                           |
| -------------------- | -------------------------------------------------------------------------------- |
| AppImage             | The AppImage file is replaced. No password.                                      |
| `.deb` / `.rpm`      | `pkexec dpkg -i` / `pkexec rpm -U`, so Linux asks for the admin password.        |
| Windows setup `.exe` | The setup runs in passive mode (progress bar, no questions) and reopens the app. |
| Windows `.msi`       | `msiexec` in passive mode.                                                       |

### How the release signs updates

Every update is signed with a minisign key, and the app refuses a file whose signature does not match the public key it was built with. The signature also names the version, so a `latest.json` that announces another version than the one signed is refused too (`requireSignedVersion`).

- The Linux and Windows build jobs read only the public key, a repository **variable**. `scripts/updater-signing.mjs config` adds it to the build with `--config`. `tauri.conf.json` keeps it empty, so `tauri dev`, local builds and pushes to `main` have no updater.
- The `release` job signs the renamed Linux and Windows files with the private key (`scripts/sign-updater-release.sh`), checks every signature against the public key, and writes `latest.json`. A key that does not match the variable stops the release before anything is published.

The `release` job checks all three updater settings before publishing.

| Settings set | Result                                                              |
| ------------ | ------------------------------------------------------------------- |
| All three    | Signed updates and `latest.json`.                                   |
| None         | The release is published without automatic updates, with a warning. |
| Only some    | The job fails and names what is missing. Nothing is published.      |

### One-time setup

1. On a trusted computer, in a checkout of this repository after `npm ci`, generate the key. It asks for a password: use a long one.

   ```bash
   npx tauri signer generate -w ~/.tauri/hermes-bot-updater.key
   ```

   This writes `~/.tauri/hermes-bot-updater.key` (private) and `~/.tauri/hermes-bot-updater.key.pub` (public).

2. In GitHub, open the repository's **Settings → Secrets and variables → Actions**.
3. On the **Secrets** tab, choose **New repository secret** twice. You can also store these secrets in the `release` environment.
   - `TAURI_SIGNING_PRIVATE_KEY`: the whole content of the private key file. Print it with `cat ~/.tauri/hermes-bot-updater.key` and paste it as one line.
   - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`: the password from step 1.
4. On the **Variables** tab, choose **New repository variable**:
   - `TAURI_UPDATER_PUBKEY`: the content of `~/.tauri/hermes-bot-updater.key.pub`, one line of base64 and nothing else. The file has no final newline, so zsh prints a `%` after `cat`; do not copy it. `cat ~/.tauri/hermes-bot-updater.key.pub; echo` avoids the mark. The release stops if the variable holds anything that is not base64, because the app's updater refuses such a key and could never install an update (v0.16.0 and v0.16.1 shipped with a `%` after the key).
5. Keep a copy of the private key file and the password in a password manager. Then delete the local key file.

The next tag is then signed. In that run, the release job's "Sign the updater files and write latest.json" step should end with `Wrote release-assets/latest.json for …`, and the release should list `latest.json`. Check what installed apps will read:

```bash
curl -sL https://github.com/ID42Studio/hermes-bot/releases/latest/download/latest.json
```

Apps installed from a release without the updater (v0.15.0 and earlier) cannot update themselves. They need one manual install of the first release that has it. From then on, updates arrive in the app.

### Keep the key safe

- **Lost key or password.** Installed apps only accept updates signed with the key they were built with. A new key means every user installs the next version by hand once. That is why the copy in step 5 matters.
- **Leaked key.** Someone who also controls a download location could sign a fake update. Generate a new key, replace the two secrets and the variable, and publish a release. Apps built with the old key still trust it, so say in the release notes that users should install that release by hand.
- Do not commit the key, and do not paste it into an issue, a pull request or a chat.

Building a tag made before this change again (Actions → **ci** → **Run workflow**) while the updater settings are set fails, because that commit does not have the signing scripts. Remove the variable for that run, or build a newer tag.

## Build the same tag again

Actions → **ci** → **Run workflow** → enter an existing tag, such as `v0.4.8`. Run it from `main` so the workflow knows how to publish. The tag's commit is what gets built, and that commit must contain these release scripts. Files already on the release are replaced. Notes are regenerated from pull requests and commits since the previous tag.

## Android signing

The APK is the same arm64 debug build CI already produces (`scripts/build-android.sh`). Do not re-zip it. Native libraries and `resources.arsc` stay uncompressed.

A push to `main` signs that APK with the Android SDK's auto-generated debug key (`~/.android/debug.keystore`). Those jobs do not read signing secrets, and they succeed when the secrets are unset. No keystore is committed.

A tag push, and a manual release run (Actions → **ci** → **Run workflow**), re-sign the published APK with a release keystore. The release job fails before it publishes if any of these repository secrets is missing:

- `ANDROID_KEYSTORE_BASE64` (base64 of the keystore file, one line)
- `ANDROID_KEYSTORE_PASSWORD` (store password)
- `ANDROID_KEY_ALIAS` (key alias)
- `ANDROID_KEY_PASSWORD` (key password)

Generate the keystore on a trusted machine. Do not commit the file or the passwords:

```bash
keytool -genkeypair -v \
  -keystore release.keystore \
  -alias hermes-bot \
  -keyalg RSA \
  -keysize 2048 \
  -validity 10000
```

`keytool` prompts for the store password and the key password. Encode the file with no line breaks:

```bash
# Linux
base64 -w0 release.keystore
# macOS
base64 < release.keystore | tr -d '\n'
```

Store that text and the two passwords as the secrets above. The alias is the `-alias` value.

This is not a Play Store key. Android refuses an update when the certificate changes (`INSTALL_FAILED_UPDATE_INCOMPATIBLE`). Phones that installed a build signed with an older key need a one-time uninstall. Later releases signed with this same key update in place.

To sign a local APK the same way, export the four variables and run `HERMES_ANDROID_RELEASE_KEYSTORE=1 ./scripts/build-android.sh`. Without that variable the script keeps the debug key and ignores the four variables.
