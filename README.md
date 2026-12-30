# Night Light Temperature Slider (`night-light-slider@yuup.com`)

A lightweight GNOME Shell extension for **GNOME 47 – 51+** that adds an inline **Night Light Color Temperature** slider (`1700 K – 4700 K`) directly into the top-right Quick Settings menu — right below the Volume and Brightness sliders.

## Features (`v1.2.0`)

- **Native `QuickSlider` Integration (Mutter 50/51 Safe):** Uses `QuickSettingsMenu.insertItemBefore()` with `column-span = 2` directly below the Brightness slider(s) and above the Quick Toggles grid. Never monkey-patches `QuickSettingsMenu.prototype` or reparents built-in Shell widgets, avoiding Mutter 51 `ClutterKeyController` crashes.
- **Exact GNOME Settings Alignment (`1700 K – 4700 K`):** Matches GNOME Control Center's Night Light slider direction (`4700 K` Less Warm on the left → `1700 K` More Warm on the right) and syncs bidirectionally with `org.gnome.settings-daemon.plugins.color`.
- **Interactive Tabular Kelvin Readout & Quick Reset to Default:** Displays the live color temperature (`e.g. 3400 K`) as a clickable tabular-numerals pill inline on the slider row — click the Kelvin readout pill (or choose **Reset to Default (2700 K)** in the submenu) to restore GNOME's schema default temperature and schedule immediately.
- **24/7 Always-On Hold (No 5-Second Reset):** Automatically switches `gsd-color` to manual 24/7 Always-On mode (`night-light-schedule-automatic = false`, `schedule-from = 0.0`, `schedule-to = 0.0`) whenever you adjust the slider or turn Night Light on outside schedule hours — eliminating both the 5-second `NightLightPreview` reset and twilight smear.
- **Lock/Unlock GSettings & D-Bus Lifecycle Hardening:** Cancels in-flight D-Bus `init_async` / `Set` calls via `Gio.Cancellable`, unbinds monitor manager properties, removes pending `GLib.Source` timers, and disconnects all `Gio.Settings`, `Gio.DBusProxy`, slider, button, and submenu signals with idempotent `destroy()` cleanup.

## Installation

### Option 1: Install from `.shell-extension.zip` (Recommended)
Download `night-light-slider@yuup.com.shell-extension.zip` from [labs.yuup.com](https://labs.yuup.com/) or [GitHub Releases](https://github.com/aol-/night-light-slider/releases/latest) and run:

```bash
gnome-extensions install --force night-light-slider@yuup.com.shell-extension.zip
```

Then log out and log back in on Wayland so GNOME Shell loads the updated local ESM module, and ensure it is enabled:

```bash
gnome-extensions enable night-light-slider@yuup.com
```

### Option 2: Install from Source
```bash
mkdir -p ~/.local/share/gnome-shell/extensions/night-light-slider@yuup.com
cp extension.js metadata.json LICENSE README.md ~/.local/share/gnome-shell/extensions/night-light-slider@yuup.com/
```

## Testing

Run the headless SpiderMonkey/GJS syntax, Kelvin readout/reset behavior, and lock/unlock GSettings signal-leak test suite (isolated in `/tmp`):

```bash
gjs -m tests/test_extension.mjs
```

## License

GPL-3.0-or-later — see [LICENSE](LICENSE).
