# Night Light Temperature Slider (`night-light-slider@yuup.com`)

A lightweight GNOME Shell extension for **GNOME 50 / 51+** that adds an inline **Night Light Color Temperature** slider (`1700 K – 4700 K`) directly into the top-right Quick Settings menu — right below the Volume and Brightness sliders.

## Features

- **Native `QuickSlider` Integration (Mutter 51 Safe):** Uses `QuickSettingsMenu.insertItemBefore()` with `column-span = 2` directly below the Brightness slider(s) (including `Soft Brightness Plus`) and above the Quick Toggles grid. Never monkey-patches `QuickSettingsMenu.prototype` or reparents built-in Shell widgets, avoiding Mutter 51 `ClutterKeyController` crashes.
- **Exact GNOME Settings Alignment (`1700 K – 4700 K`):** Matches GNOME Control Center's Night Light slider direction (`4700 K` Less Warm on the left → `1700 K` More Warm on the right) and syncs bidirectionally with `org.gnome.settings-daemon.plugins.color` (`night-light-temperature` & `night-light-enabled`).
- **24/7 Always-On Hold (No 5-Second Reset):** Automatically switches `gsd-color` to manual 24/7 Always-On mode (`night-light-schedule-automatic = false`, `schedule-from = 0.0`, `schedule-to = 0.0`) whenever you adjust the slider or turn Night Light on outside schedule hours — eliminating both the 5-second `NightLightPreview` reset and the 1-hour twilight smear so your exact Kelvin stays locked until you toggle Night Light off.
- **Live Tabular Kelvin Readout:** Displays the live color temperature (`e.g. 3737K`) inline on the slider row as you drag, scroll, or step with arrow keys.
- **Interactive Icon Toggle & Schedule/Preset Submenu:** Click the left Night Light icon to toggle Night Light on/off immediately (even during daytime), or click the `>` chevron to switch between **Always On (24/7 Manual)**, **Evening Schedule**, and **Sunset to Sunrise**, pick one-click presets (`4700 K`, `4000 K`, `3400 K`, `2700 K`, `1700 K`), or open Display & Night Light Settings.

## Installation

### Option 1: Install from `.shell-extension.zip` (Recommended)
Download `night-light-slider@yuup.com.shell-extension.zip` from [labs.yuup.com](https://labs.yuup.com/) or [GitHub Releases](https://github.com/aol-/night-light-slider/releases/latest) and run:

```bash
gnome-extensions install --force night-light-slider@yuup.com.shell-extension.zip
```

Then log out and log back in (required on Wayland for GNOME Shell to reload updated local extension modules), and ensure it is enabled:

```bash
gnome-extensions enable night-light-slider@yuup.com
```

### Option 2: Install from Source
```bash
mkdir -p ~/.local/share/gnome-shell/extensions/night-light-slider@yuup.com
cp extension.js metadata.json LICENSE README.md ~/.local/share/gnome-shell/extensions/night-light-slider@yuup.com/
```

Log out and log back in on Wayland, then run:

```bash
gnome-extensions enable night-light-slider@yuup.com
```

## License

GPL-3.0-or-later — see [LICENSE](LICENSE).
