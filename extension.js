/*
 * Night Light Temperature Slider for GNOME Shell 50/51+
 * Adds an inline Night Light color temperature slider (1700K–4700K) with a live
 * Kelvin readout, interactive Night Light toggle icon, instant gsd-color LUT
 * preview, and one-click Kelvin presets directly to the Quick Settings menu.
 *
 * Uses QuickSettingsMenu.insertItemBefore() without monkey-patching
 * QuickSettingsMenu.prototype or reparenting built-in Shell widgets so
 * Mutter 51's ClutterKeyController actors remain untouched.
 */

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {QuickSlider} from 'resource:///org/gnome/shell/ui/quickSettings.js';

const COLOR_SCHEMA = 'org.gnome.settings-daemon.plugins.color';
const COLOR_BUS_NAME = 'org.gnome.SettingsDaemon.Color';
const COLOR_OBJECT_PATH = '/org/gnome/SettingsDaemon/Color';
const COLOR_INTERFACE_NAME = 'org.gnome.SettingsDaemon.Color';

// Matches GNOME Control Center's CcNightLightPage range and inverted direction:
// 0.0 (left) = 4700K (Less Warm) -> 1.0 (right) = 1700K (More Warm)
const MIN_TEMP_K = 1700;
const MAX_TEMP_K = 4700;
const PREVIEW_DURATION_S = 5;
const PREVIEW_THROTTLE_MS = 450;
const PRESET_MATCH_TOLERANCE_K = 50;

const PRESETS = [
    {kelvin: 4700, label: '4700 K — Mild Warm'},
    {kelvin: 4000, label: '4000 K — Soft Warm'},
    {kelvin: 3400, label: '3400 K — Balanced'},
    {kelvin: 2700, label: '2700 K — Incandescent'},
    {kelvin: 1700, label: '1700 K — Candlelight'},
];

const COLOR_IFACE_XML = `
<node>
  <interface name="org.gnome.SettingsDaemon.Color">
    <method name="NightLightPreview">
      <arg type="u" name="duration" direction="in"/>
    </method>
    <property name="NightLightActive" type="b" access="read"/>
    <property name="Temperature" type="u" access="readwrite"/>
    <property name="DisabledUntilTomorrow" type="b" access="readwrite"/>
    <property name="Sunrise" type="d" access="read"/>
    <property name="Sunset" type="d" access="read"/>
  </interface>
</node>`;

const colorInterfaceInfo = Gio.DBusInterfaceInfo.new_for_xml(COLOR_IFACE_XML);

function kelvinToSlider(kelvin) {
    const clamped = Math.min(MAX_TEMP_K, Math.max(MIN_TEMP_K, kelvin));
    return (MAX_TEMP_K - clamped) / (MAX_TEMP_K - MIN_TEMP_K);
}

function sliderToKelvin(value) {
    const clamped = Math.min(1.0, Math.max(0.0, value));
    return Math.round(MAX_TEMP_K - clamped * (MAX_TEMP_K - MIN_TEMP_K));
}

const NightLightTemperatureSlider = GObject.registerClass(
class NightLightTemperatureSlider extends QuickSlider {
    _init() {
        super._init({
            iconName: 'night-light-symbolic',
            iconReactive: true,
            iconLabel: 'Toggle Night Light',
            menuEnabled: true,
            menuButtonAccessibleName: 'Open Night Light temperature presets',
        });

        this._destroyed = false;
        this._syncing = false;
        this._lastPreviewUs = 0;
        this._previewTimerId = 0;
        this._cancellable = new Gio.Cancellable();
        this._presetItems = [];

        this.slider.accessible_name = 'Night Light Temperature';

        // Insert live tabular-numerals Kelvin badge right before the submenu chevron
        this._tempLabel = new St.Label({
            text: '',
            y_align: Clutter.ActorAlign.CENTER,
            style: 'font-size: 0.8em; font-weight: 600; opacity: 0.82; min-width: 3.7em; text-align: right; margin-left: 4px; margin-right: 2px; font-feature-settings: "tnum";',
        });
        const box = this.get_child();
        if (box && this._menuButton && this._menuButton.get_parent() === box)
            box.insert_child_below(this._tempLabel, this._menuButton);
        else if (box)
            box.add_child(this._tempLabel);

        // Bind visibility to hardware/compositor Night Light support
        const monitorManager = global.backend.get_monitor_manager();
        this._monitorBinding = monitorManager.bind_property(
            'night-light-supported',
            this, 'visible',
            GObject.BindingFlags.SYNC_CREATE
        );

        // Build expandable preset submenu
        this.menu.setHeader('night-light-symbolic', 'Night Light Temperature', '');
        this._presetSection = new PopupMenu.PopupMenuSection();
        for (const preset of PRESETS) {
            const item = new PopupMenu.PopupMenuItem(preset.label);
            item.connectObject('activate', () => {
                this._applyKelvin(preset.kelvin, false);
            }, this);
            this._presetSection.addMenuItem(item);
            this._presetItems.push({kelvin: preset.kelvin, item});
        }
        this.menu.addMenuItem(this._presetSection);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.menu.addSettingsAction('Display & Night Light Settings', 'gnome-display-panel.desktop');

        // GSettings for org.gnome.settings-daemon.plugins.color
        this._settings = new Gio.Settings({schema_id: COLOR_SCHEMA});
        this._settings.connectObject(
            'changed::night-light-temperature', () => this._syncFromSettings(),
            'changed::night-light-enabled', () => this._syncState(),
            this
        );

        // Connect slider drag/scroll/keyboard changes and icon click toggle
        this.slider.connectObject('notify::value', () => {
            if (!this._syncing)
                this._onSliderChanged();
        }, this);

        this.connectObject('icon-clicked', () => this._onIconClicked(), this);

        // Connect to org.gnome.SettingsDaemon.Color for active/paused state
        this._proxy = new Gio.DBusProxy({
            g_connection: Gio.DBus.session,
            g_name: COLOR_BUS_NAME,
            g_object_path: COLOR_OBJECT_PATH,
            g_interface_name: colorInterfaceInfo.name,
            g_interface_info: colorInterfaceInfo,
        });
        this._proxy.connectObject('g-properties-changed', () => {
            if (!this._destroyed)
                this._syncState();
        }, this);
        this._proxy.init_async(GLib.PRIORITY_DEFAULT, this._cancellable)
            .then(() => {
                if (!this._destroyed)
                    this._syncState();
            })
            .catch(e => {
                if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    console.warn(`[night-light-slider] Color D-Bus proxy init failed: ${e.message}`);
            });

        this._syncFromSettings();
    }

    _getProxyBool(propName) {
        try {
            const val = this._proxy?.get_cached_property(propName);
            return val ? Boolean(val.unpack()) : false;
        } catch {
            return false;
        }
    }

    _syncFromSettings() {
        if (this._destroyed || !this._settings)
            return;

        const kelvin = this._settings.get_uint('night-light-temperature');
        this._syncing = true;
        this.slider.value = kelvinToSlider(kelvin);
        this._syncing = false;

        this._tempLabel.text = `${kelvin}K`;
        this._updatePresets(kelvin);
        this._syncState(kelvin);
    }

    _syncState(kelvinOverride = null) {
        if (this._destroyed || !this._settings)
            return;

        const kelvin = kelvinOverride ?? this._settings.get_uint('night-light-temperature');
        const enabled = this._settings.get_boolean('night-light-enabled');
        const active = this._getProxyBool('NightLightActive');
        const disabledUntilTomorrow = this._getProxyBool('DisabledUntilTomorrow');

        let statusText;
        if (active) {
            this._icon.style = 'color: #ffad42;';
            statusText = `Active • ${kelvin} K`;
        } else if (enabled && disabledUntilTomorrow) {
            this._icon.style = 'opacity: 0.5;';
            statusText = `Paused Until Tomorrow • ${kelvin} K`;
        } else if (enabled) {
            this._icon.style = 'color: #ffd299; opacity: 0.85;';
            statusText = `Scheduled • ${kelvin} K`;
        } else {
            this._icon.style = 'opacity: 0.5;';
            statusText = `Off • ${kelvin} K`;
        }

        this.menu.setHeader('night-light-symbolic', 'Night Light Temperature', statusText);
    }

    _updatePresets(kelvin) {
        let bestEntry = null;
        let bestDiff = Infinity;
        for (const entry of this._presetItems) {
            const diff = Math.abs(entry.kelvin - kelvin);
            if (diff < bestDiff) {
                bestDiff = diff;
                bestEntry = entry;
            }
        }
        for (const entry of this._presetItems) {
            const isMatch = entry === bestEntry && bestDiff <= PRESET_MATCH_TOLERANCE_K;
            entry.item.setOrnament(isMatch ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
        }
    }

    _onSliderChanged() {
        const kelvin = sliderToKelvin(this.slider.value);
        this._applyKelvin(kelvin, true);
    }

    _applyKelvin(kelvin, throttledPreview) {
        if (this._destroyed || !this._settings)
            return;

        this._tempLabel.text = `${kelvin}K`;
        this._updatePresets(kelvin);

        if (this._settings.get_uint('night-light-temperature') !== kelvin)
            this._settings.set_uint('night-light-temperature', kelvin);

        if (!this._settings.get_boolean('night-light-enabled'))
            this._settings.set_boolean('night-light-enabled', true);

        if (this._getProxyBool('DisabledUntilTomorrow'))
            this._setDisabledUntilTomorrow(false);

        this._syncState(kelvin);
        this._triggerPreview(throttledPreview);
    }

    _onIconClicked() {
        if (this._destroyed || !this._settings)
            return;

        const enabled = this._settings.get_boolean('night-light-enabled');
        const disabledUntilTomorrow = this._getProxyBool('DisabledUntilTomorrow');

        if (!enabled) {
            this._settings.set_boolean('night-light-enabled', true);
            if (disabledUntilTomorrow)
                this._setDisabledUntilTomorrow(false);
        } else if (disabledUntilTomorrow) {
            this._setDisabledUntilTomorrow(false);
        } else {
            this._settings.set_boolean('night-light-enabled', false);
        }
    }

    _triggerPreview(throttled) {
        if (this._destroyed)
            return;

        if (!throttled) {
            if (this._previewTimerId) {
                GLib.Source.remove(this._previewTimerId);
                this._previewTimerId = 0;
            }
            this._lastPreviewUs = GLib.get_monotonic_time();
            this._callNightLightPreview();
            return;
        }

        const nowUs = GLib.get_monotonic_time();
        const elapsedMs = (nowUs - this._lastPreviewUs) / 1000;
        if (elapsedMs >= PREVIEW_THROTTLE_MS) {
            if (this._previewTimerId) {
                GLib.Source.remove(this._previewTimerId);
                this._previewTimerId = 0;
            }
            this._lastPreviewUs = nowUs;
            this._callNightLightPreview();
        } else if (!this._previewTimerId) {
            const delayMs = Math.max(10, Math.ceil(PREVIEW_THROTTLE_MS - elapsedMs));
            this._previewTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
                this._previewTimerId = 0;
                if (!this._destroyed) {
                    this._lastPreviewUs = GLib.get_monotonic_time();
                    this._callNightLightPreview();
                }
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _callNightLightPreview() {
        Gio.DBus.session.call(
            COLOR_BUS_NAME,
            COLOR_OBJECT_PATH,
            COLOR_INTERFACE_NAME,
            'NightLightPreview',
            new GLib.Variant('(u)', [PREVIEW_DURATION_S]),
            null,
            Gio.DBusCallFlags.NONE,
            -1,
            this._cancellable,
            (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.debug(`[night-light-slider] NightLightPreview failed: ${e.message}`);
                }
            }
        );
    }

    _setDisabledUntilTomorrow(disabled) {
        Gio.DBus.session.call(
            COLOR_BUS_NAME,
            COLOR_OBJECT_PATH,
            'org.freedesktop.DBus.Properties',
            'Set',
            new GLib.Variant('(ssv)', [
                COLOR_INTERFACE_NAME,
                'DisabledUntilTomorrow',
                new GLib.Variant('b', disabled),
            ]),
            null,
            Gio.DBusCallFlags.NONE,
            -1,
            this._cancellable,
            (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.debug(`[night-light-slider] Set DisabledUntilTomorrow failed: ${e.message}`);
                }
            }
        );
    }

    destroy() {
        this._destroyed = true;

        if (this._previewTimerId) {
            GLib.Source.remove(this._previewTimerId);
            this._previewTimerId = 0;
        }
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
        if (this._monitorBinding) {
            this._monitorBinding.unbind();
            this._monitorBinding = null;
        }

        // Close submenu synchronously before destroying so QuickSettingsMenu un-dims cleanly
        this.menu?.close({animate: false});

        for (const entry of this._presetItems)
            entry.item.disconnectObject(this);
        this._presetItems = [];

        this.slider?.disconnectObject(this);
        this._settings?.disconnectObject(this);
        this._settings = null;
        this._proxy?.disconnectObject(this);
        this._proxy = null;
        this.disconnectObject(this);

        super.destroy();
    }
});

export default class NightLightSliderExtension extends Extension {
    enable() {
        this._waitTimerId = 0;
        this._sliderItem = null;

        const qs = Main.panel.statusArea.quickSettings;
        if (qs?._brightness?.quickSettingsItems?.[0]?.get_parent()) {
            this._attachSlider(qs);
            return;
        }

        let attempts = 0;
        this._waitTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
            attempts += 1;
            const currentQs = Main.panel.statusArea.quickSettings;
            if (currentQs?._brightness?.quickSettingsItems?.[0]?.get_parent()) {
                this._waitTimerId = 0;
                this._attachSlider(currentQs);
                return GLib.SOURCE_REMOVE;
            }
            if (attempts >= 40) {
                this._waitTimerId = 0;
                if (currentQs?.menu)
                    this._attachSlider(currentQs);
                else
                    console.warn('[night-light-slider] Quick Settings menu not ready.');
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _attachSlider(qs) {
        if (this._sliderItem)
            return;

        this._sliderItem = new NightLightTemperatureSlider();

        const brightnessItem = qs._brightness?.quickSettingsItems?.[0];
        const grid = brightnessItem?.get_parent();

        let sibling = null;
        if (grid && brightnessItem) {
            const nChildren = grid.get_n_children();
            let brightnessIdx = -1;
            for (let i = 0; i < nChildren; i++) {
                if (grid.get_child_at_index(i) === brightnessItem) {
                    brightnessIdx = i;
                    break;
                }
            }
            if (brightnessIdx >= 0) {
                for (let i = brightnessIdx + 1; i < nChildren; i++) {
                    const child = grid.get_child_at_index(i);
                    if (!(child instanceof QuickSlider)) {
                        sibling = child;
                        break;
                    }
                }
            }
        }

        if (sibling && sibling.get_parent() === qs.menu._grid)
            qs.menu.insertItemBefore(this._sliderItem, sibling, 2);
        else
            qs.menu.addItem(this._sliderItem, 2);
    }

    disable() {
        if (this._waitTimerId) {
            GLib.Source.remove(this._waitTimerId);
            this._waitTimerId = 0;
        }
        if (this._sliderItem) {
            this._sliderItem.destroy();
            this._sliderItem = null;
        }
    }
}
