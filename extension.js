/*
 * Night Light Temperature Slider for GNOME Shell 50/51+
 * Adds an inline Night Light color temperature slider (1700K–4700K) with a live
 * Kelvin readout, interactive Night Light toggle icon, 24/7 Always-On hold,
 * schedule mode selector, and one-click Kelvin presets directly to Quick Settings.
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
const PRESET_MATCH_TOLERANCE_K = 50;
const DEFAULT_MANUAL_FROM = 20.0;
const DEFAULT_MANUAL_TO = 6.0;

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

function formatHour(hourFloat) {
    const wrapped = ((hourFloat % 24) + 24) % 24;
    const totalMins = Math.round(wrapped * 60) % (24 * 60);
    const hh = String(Math.floor(totalMins / 60)).padStart(2, '0');
    const mm = String(totalMins % 60).padStart(2, '0');
    return `${hh}:${mm}`;
}

const NightLightTemperatureSlider = GObject.registerClass(
class NightLightTemperatureSlider extends QuickSlider {
    _init() {
        super._init({
            iconName: 'night-light-symbolic',
            iconReactive: true,
            iconLabel: 'Toggle Night Light',
            menuEnabled: true,
            menuButtonAccessibleName: 'Open Night Light temperature and schedule menu',
        });

        this._destroyed = false;
        this._syncing = false;
        this._cancellable = new Gio.Cancellable();
        this._presetItems = [];
        this._modeItems = [];
        this._savedManualSchedule = {
            from: DEFAULT_MANUAL_FROM,
            to: DEFAULT_MANUAL_TO,
        };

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

        // GSettings for org.gnome.settings-daemon.plugins.color
        this._settings = new Gio.Settings({schema_id: COLOR_SCHEMA});
        this._rememberManualScheduleIfValid();

        // Build expandable schedule & preset submenu
        this.menu.setHeader('night-light-symbolic', 'Night Light Temperature', '');

        this._modeSection = new PopupMenu.PopupMenuSection();
        this._alwaysOnItem = new PopupMenu.PopupMenuItem('Always On (24/7 Manual)');
        this._alwaysOnItem.connectObject('activate', () => {
            this._enableAlwaysOnSchedule();
            if (!this._settings.get_boolean('night-light-enabled'))
                this._settings.set_boolean('night-light-enabled', true);
            if (this._getProxyBool('DisabledUntilTomorrow'))
                this._setDisabledUntilTomorrow(false);
        }, this);

        this._manualScheduleItem = new PopupMenu.PopupMenuItem(this._formatManualScheduleLabel());
        this._manualScheduleItem.connectObject('activate', () => {
            const {from, to} = this._savedManualSchedule;
            if (this._settings.get_boolean('night-light-schedule-automatic'))
                this._settings.set_boolean('night-light-schedule-automatic', false);
            if (this._settings.get_double('night-light-schedule-from') !== from)
                this._settings.set_double('night-light-schedule-from', from);
            if (this._settings.get_double('night-light-schedule-to') !== to)
                this._settings.set_double('night-light-schedule-to', to);
            if (!this._settings.get_boolean('night-light-enabled'))
                this._settings.set_boolean('night-light-enabled', true);
        }, this);

        this._autoScheduleItem = new PopupMenu.PopupMenuItem('Sunset to Sunrise');
        this._autoScheduleItem.connectObject('activate', () => {
            if (!this._settings.get_boolean('night-light-schedule-automatic'))
                this._settings.set_boolean('night-light-schedule-automatic', true);
            if (!this._settings.get_boolean('night-light-enabled'))
                this._settings.set_boolean('night-light-enabled', true);
        }, this);

        this._modeSection.addMenuItem(this._alwaysOnItem);
        this._modeSection.addMenuItem(this._manualScheduleItem);
        this._modeSection.addMenuItem(this._autoScheduleItem);
        this._modeItems = [
            this._alwaysOnItem,
            this._manualScheduleItem,
            this._autoScheduleItem,
        ];
        this.menu.addMenuItem(this._modeSection);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._presetSection = new PopupMenu.PopupMenuSection();
        for (const preset of PRESETS) {
            const item = new PopupMenu.PopupMenuItem(preset.label);
            item.connectObject('activate', () => {
                this._applyKelvin(preset.kelvin);
            }, this);
            this._presetSection.addMenuItem(item);
            this._presetItems.push({kelvin: preset.kelvin, item});
        }
        this.menu.addMenuItem(this._presetSection);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.menu.addSettingsAction('Display & Night Light Settings', 'gnome-display-panel.desktop');

        // Watch GSettings changes
        this._settings.connectObject(
            'changed::night-light-temperature', () => this._syncFromSettings(),
            'changed::night-light-enabled', () => this._syncState(),
            'changed::night-light-schedule-automatic', () => this._syncState(),
            'changed::night-light-schedule-from', () => {
                this._rememberManualScheduleIfValid();
                this._syncState();
            },
            'changed::night-light-schedule-to', () => {
                this._rememberManualScheduleIfValid();
                this._syncState();
            },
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

    _rememberManualScheduleIfValid() {
        if (!this._settings)
            return;
        const from = this._settings.get_double('night-light-schedule-from');
        const to = this._settings.get_double('night-light-schedule-to');
        if (Math.abs(from - to) >= 0.001)
            this._savedManualSchedule = {from, to};
    }

    _formatManualScheduleLabel() {
        const {from, to} = this._savedManualSchedule;
        return `Evening Schedule (${formatHour(from)} – ${formatHour(to)})`;
    }

    _isAlwaysOnSchedule() {
        if (!this._settings)
            return false;
        return !this._settings.get_boolean('night-light-schedule-automatic') &&
            Math.abs(
                this._settings.get_double('night-light-schedule-from') -
                this._settings.get_double('night-light-schedule-to')
            ) < 0.001;
    }

    _enableAlwaysOnSchedule() {
        if (!this._settings)
            return;
        this._rememberManualScheduleIfValid();
        if (this._settings.get_boolean('night-light-schedule-automatic'))
            this._settings.set_boolean('night-light-schedule-automatic', false);
        if (this._settings.get_double('night-light-schedule-from') !== 0.0)
            this._settings.set_double('night-light-schedule-from', 0.0);
        if (this._settings.get_double('night-light-schedule-to') !== 0.0)
            this._settings.set_double('night-light-schedule-to', 0.0);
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
        const autoSchedule = this._settings.get_boolean('night-light-schedule-automatic');
        const alwaysOn = this._isAlwaysOnSchedule();
        const active = this._getProxyBool('NightLightActive');
        const disabledUntilTomorrow = this._getProxyBool('DisabledUntilTomorrow');

        this._manualScheduleItem.label.text = this._formatManualScheduleLabel();
        this._alwaysOnItem.setOrnament(alwaysOn ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
        this._autoScheduleItem.setOrnament(autoSchedule ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
        this._manualScheduleItem.setOrnament(
            (!alwaysOn && !autoSchedule) ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE
        );

        let statusText;
        if (active) {
            this._icon.style = 'color: #ffad42;';
            statusText = alwaysOn
                ? `Active (Always On) • ${kelvin} K`
                : `Active (Scheduled) • ${kelvin} K`;
        } else if (enabled && disabledUntilTomorrow) {
            this._icon.style = 'opacity: 0.5;';
            statusText = `Paused Until Tomorrow • ${kelvin} K`;
        } else if (enabled) {
            this._icon.style = 'color: #ffd299; opacity: 0.85;';
            if (autoSchedule) {
                statusText = `Scheduled (Sunset–Sunrise) • ${kelvin} K`;
            } else {
                const from = this._settings.get_double('night-light-schedule-from');
                const to = this._settings.get_double('night-light-schedule-to');
                statusText = `Scheduled (${formatHour(from)}–${formatHour(to)}) • ${kelvin} K`;
            }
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
        this._applyKelvin(kelvin);
    }

    _applyKelvin(kelvin) {
        if (this._destroyed || !this._settings)
            return;

        this._tempLabel.text = `${kelvin}K`;
        this._updatePresets(kelvin);

        // Hold manually adjusted temperatures 24/7 (schedule 0.0–0.0) so gsd-color
        // applies and keeps the exact Kelvin without a 5s preview reset or twilight smear.
        if (!this._isAlwaysOnSchedule())
            this._enableAlwaysOnSchedule();

        if (this._settings.get_uint('night-light-temperature') !== kelvin)
            this._settings.set_uint('night-light-temperature', kelvin);

        if (!this._settings.get_boolean('night-light-enabled'))
            this._settings.set_boolean('night-light-enabled', true);

        if (this._getProxyBool('DisabledUntilTomorrow'))
            this._setDisabledUntilTomorrow(false);

        this._syncState(kelvin);
    }

    _onIconClicked() {
        if (this._destroyed || !this._settings)
            return;

        const enabled = this._settings.get_boolean('night-light-enabled');
        const active = this._getProxyBool('NightLightActive');
        const disabledUntilTomorrow = this._getProxyBool('DisabledUntilTomorrow');

        if (enabled && active && !disabledUntilTomorrow) {
            this._settings.set_boolean('night-light-enabled', false);
        } else {
            if (!active)
                this._enableAlwaysOnSchedule();
            if (!enabled)
                this._settings.set_boolean('night-light-enabled', true);
            if (disabledUntilTomorrow)
                this._setDisabledUntilTomorrow(false);
        }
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

        for (const item of this._modeItems)
            item.disconnectObject(this);
        this._modeItems = [];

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
