#!/usr/bin/env gjs -m
/*
 * Headless SpiderMonkey/GJS test suite for night-light-slider@yuup.com
 * Audits metadata, Kelvin math/readout formatting, quick reset-to-default action
 * (both inline Kelvin readout button & submenu item), and zero leaked GSettings,
 * DBusProxy, binding, menu, or GLib timer signals across lock/unlock cycles.
 */

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import system from 'system';

const decoder = new TextDecoder('utf-8');

function fail(msg) {
    throw new Error(msg);
}

function assert(cond, msg) {
    if (!cond)
        fail(`Assertion failed: ${msg}`);
}

function assertEq(actual, expected, msg) {
    if (actual !== expected)
        fail(`${msg}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function readText(path) {
    const [ok, bytes] = GLib.file_get_contents(path);
    assert(ok, `Failed to read ${path}`);
    return decoder.decode(bytes);
}

function writeText(path, text) {
    GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
    GLib.file_set_contents(path, text);
}

function rmRf(path) {
    const file = Gio.File.new_for_path(path);
    if (!file.query_exists(null))
        return;
    const ftype = file.query_file_type(Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    if (ftype === Gio.FileType.DIRECTORY) {
        const enumerator = file.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        let child;
        while ((child = enumerator.next_file(null)) !== null)
            rmRf(GLib.build_filenamev([path, child.get_name()]));
        enumerator.close(null);
    }
    file.delete(null);
}

const scriptFile = Gio.File.new_for_uri(import.meta.url);
const repoRoot = scriptFile.get_parent().get_parent().get_path();
const tmpDir = GLib.dir_make_tmp('night-light-slider-test-XXXXXX');

let passed = 0;
let failed = 0;

function runTest(name, fn) {
    try {
        fn();
        passed++;
        print(`  [PASS] ${name}`);
    } catch (err) {
        failed++;
        printerr(`  [FAIL] ${name}: ${err?.message ?? err}`);
        if (err?.stack)
            printerr(err.stack);
    }
}

try {
    const metadata = JSON.parse(readText(GLib.build_filenamev([repoRoot, 'metadata.json'])));
    runTest('metadata.json schema & GNOME 47-51 contract', () => {
        assertEq(metadata.uuid, 'night-light-slider@yuup.com', 'uuid');
        assert(Number.isInteger(metadata.version) && metadata.version >= 3, 'version >= 3');
        for (const v of ['47', '48', '49', '50', '51'])
            assert(metadata['shell-version'].includes(v), `shell-version includes ${v}`);
        assertEq(metadata.url, 'https://github.com/aol-/night-light-slider', 'url');
    });

    const harness = {
        activeTimers: new Map(),
        nextTimerId: 100,
        allSignals: new Map(),
        activeBindings: new Set(),
        settingsValues: {},
        settingsDefaults: {
            'night-light-temperature': 2700,
            'night-light-enabled': false,
            'night-light-schedule-automatic': true,
            'night-light-schedule-from': 20.0,
            'night-light-schedule-to': 6.0,
        },
        proxyProps: {
            NightLightActive: false,
            DisabledUntilTomorrow: false,
        },
        dbusCalls: [],
        lastSettingsObj: null,
        grid: null,
        brightnessItem: null,
        volumeOutputItem: null,
        activeSignalCount() {
            let n = 0;
            for (const list of this.allSignals.values())
                n += list.length;
            return n;
        },
        reset() {
            this.activeTimers.clear();
            this.allSignals.clear();
            this.activeBindings.clear();
            this.settingsValues = {...this.settingsDefaults};
            this.proxyProps = {NightLightActive: false, DisabledUntilTomorrow: false};
            this.dbusCalls.length = 0;
            this.lastSettingsObj = null;
            this.grid = null;
            this.brightnessItem = null;
            this.volumeOutputItem = null;
        },
        fireTimers() {
            for (const [id, cb] of [...this.activeTimers.entries()]) {
                this.activeTimers.delete(id);
                const keep = cb();
                if (keep === GLib.SOURCE_CONTINUE)
                    this.activeTimers.set(id, cb);
            }
        },
    };
    globalThis.__NLS_HARNESS__ = harness;

    globalThis.global = {
        backend: {
            get_monitor_manager() {
                return {
                    bind_property(_srcProp, target, targetProp) {
                        target[targetProp] = true;
                        const binding = {
                            unbind() {
                                harness.activeBindings.delete(binding);
                            },
                        };
                        harness.activeBindings.add(binding);
                        return binding;
                    },
                };
            },
        },
    };

    const mocksDir = GLib.build_filenamev([tmpDir, 'mocks']);

    writeText(GLib.build_filenamev([mocksDir, 'signalBase.mjs']), `
let nextId = 1;
export class SignalEmitter {
    constructor() {
        this._sigEntries = [];
        globalThis.__NLS_HARNESS__.allSignals.set(this, this._sigEntries);
    }
    connect(signal, cb) {
        const id = nextId++;
        this._sigEntries.push({id, signal, cb, owner: null});
        return id;
    }
    disconnect(id) {
        const idx = this._sigEntries.findIndex(e => e.id === id);
        if (idx < 0)
            throw new Error('Unknown disconnect id ' + id);
        this._sigEntries.splice(idx, 1);
    }
    connectObject(...args) {
        const owner = args[args.length - 1];
        for (let i = 0; i < args.length - 1; i += 2) {
            this._sigEntries.push({id: nextId++, signal: args[i], cb: args[i + 1], owner});
        }
    }
    disconnectObject(owner) {
        for (let i = this._sigEntries.length - 1; i >= 0; i--) {
            if (this._sigEntries[i].owner === owner)
                this._sigEntries.splice(i, 1);
        }
    }
    emit(signal, ...args) {
        let lastResult = undefined;
        for (const entry of [...this._sigEntries]) {
            if (entry.signal === signal)
                lastResult = entry.cb(this, ...args);
        }
        return lastResult;
    }
}
`);

    writeText(GLib.build_filenamev([mocksDir, 'clutter.mjs']), `
export default {
    ActorAlign: {CENTER: 2},
    BUTTON_PRIMARY: 1,
    BUTTON_MIDDLE: 2,
    EVENT_PROPAGATE: false,
    EVENT_STOP: true,
};
`);

    writeText(GLib.build_filenamev([mocksDir, 'gobject.mjs']), `
export default {
    BindingFlags: {SYNC_CREATE: 1},
    registerClass(cls) { return cls; },
};
`);

    writeText(GLib.build_filenamev([mocksDir, 'glib.mjs']), `
import RealGLib from 'gi://GLib';

const WrappedSource = new Proxy(RealGLib.Source, {
    get(target, prop) {
        if (prop === 'remove') {
            return id => {
                globalThis.__NLS_HARNESS__.activeTimers.delete(id);
                return true;
            };
        }
        return target[prop];
    },
});

export default new Proxy(RealGLib, {
    get(target, prop) {
        if (prop === 'Source')
            return WrappedSource;
        if (prop === 'timeout_add') {
            return (_prio, _ms, cb) => {
                const h = globalThis.__NLS_HARNESS__;
                const id = h.nextTimerId++;
                h.activeTimers.set(id, cb);
                return id;
            };
        }
        return target[prop];
    },
});
`);

    writeText(GLib.build_filenamev([mocksDir, 'gio.mjs']), `
import RealGio from 'gi://Gio';
import RealGLib from 'gi://GLib';
import {SignalEmitter} from './signalBase.mjs';

class MockSettings extends SignalEmitter {
    constructor({schema_id}) {
        super();
        this.schema_id = schema_id;
        globalThis.__NLS_HARNESS__.lastSettingsObj = this;
    }
    get_default_value(key) {
        const val = globalThis.__NLS_HARNESS__.settingsDefaults[key];
        if (typeof val === 'number' && key === 'night-light-temperature')
            return new RealGLib.Variant('u', val);
        return null;
    }
    get_uint(key) { return globalThis.__NLS_HARNESS__.settingsValues[key]; }
    set_uint(key, val) {
        globalThis.__NLS_HARNESS__.settingsValues[key] = val;
        this.emit('changed::' + key);
    }
    get_boolean(key) { return Boolean(globalThis.__NLS_HARNESS__.settingsValues[key]); }
    set_boolean(key, val) {
        globalThis.__NLS_HARNESS__.settingsValues[key] = Boolean(val);
        this.emit('changed::' + key);
    }
    get_double(key) { return Number(globalThis.__NLS_HARNESS__.settingsValues[key]); }
    set_double(key, val) {
        globalThis.__NLS_HARNESS__.settingsValues[key] = Number(val);
        this.emit('changed::' + key);
    }
    reset(key) {
        const h = globalThis.__NLS_HARNESS__;
        h.settingsValues[key] = h.settingsDefaults[key];
        this.emit('changed::' + key);
    }
}

class MockDBusProxy extends SignalEmitter {
    constructor(props) {
        super();
        this.props = props;
    }
    init_async(_prio, cancellable) {
        return new Promise((resolve, reject) => {
            if (cancellable?.is_cancelled()) {
                const err = new RealGLib.Error(RealGio.IOErrorEnum, RealGio.IOErrorEnum.CANCELLED, 'cancelled');
                reject(err);
                return;
            }
            resolve();
        });
    }
    get_cached_property(name) {
        const h = globalThis.__NLS_HARNESS__;
        if (!Object.prototype.hasOwnProperty.call(h.proxyProps, name))
            return null;
        return new RealGLib.Variant('b', Boolean(h.proxyProps[name]));
    }
}

const mockSession = {
    call(_bus, _path, _iface, method, params, _reply, _flags, _timeout, cancellable, cb) {
        const h = globalThis.__NLS_HARNESS__;
        if (cancellable?.is_cancelled())
            return;
        h.dbusCalls.push({method, params: params.deep_unpack()});
        if (method === 'Set') {
            const [, prop, val] = params.deep_unpack();
            h.proxyProps[prop] = val instanceof RealGLib.Variant ? val.deep_unpack() : val;
        }
        cb?.({call_finish() { return new RealGLib.Variant('()', []); }}, {});
    },
};

export default new Proxy(RealGio, {
    get(target, prop) {
        if (prop === 'Settings')
            return MockSettings;
        if (prop === 'DBusProxy')
            return MockDBusProxy;
        if (prop === 'DBus')
            return {session: mockSession};
        return target[prop];
    },
});
`);

    writeText(GLib.build_filenamev([mocksDir, 'st.mjs']), `
import {SignalEmitter} from './signalBase.mjs';

class Actor extends SignalEmitter {
    constructor(props = {}) {
        super();
        this._children = [];
        this._parent = null;
        this.destroyed = false;
        Object.assign(this, props);
    }
    get_parent() { return this._parent; }
    get_n_children() { return this._children.length; }
    get_child_at_index(i) { return this._children[i]; }
    add_child(c) { c._parent = this; this._children.push(c); }
    insert_child_below(c, sibling) {
        c._parent = this;
        const idx = this._children.indexOf(sibling);
        if (idx >= 0) this._children.splice(idx, 0, c);
        else this._children.push(c);
    }
    destroy() {
        if (!this.destroyed) {
            this.destroyed = true;
            this.emit('destroy');
        }
    }
}

export class BoxLayout extends Actor {}
export class Label extends Actor {}
export class Button extends Actor {}
export default {BoxLayout, Label, Button};
`);

    writeText(GLib.build_filenamev([mocksDir, 'popupMenu.mjs']), `
import {SignalEmitter} from './signalBase.mjs';

export const Ornament = {NONE: 0, DOT: 1, CHECK: 2};

export class PopupMenuItem extends SignalEmitter {
    constructor(text) {
        super();
        this.label = {text};
        this.ornament = Ornament.NONE;
        this.sensitive = true;
    }
    setOrnament(o) { this.ornament = o; }
    setSensitive(s) { this.sensitive = Boolean(s); }
}

export class PopupMenuSection {
    constructor() { this.items = []; }
    addMenuItem(item) { this.items.push(item); }
}

export class PopupSeparatorMenuItem {}
`);

    writeText(GLib.build_filenamev([mocksDir, 'quickSettings.mjs']), `
import {SignalEmitter} from './signalBase.mjs';
import St from './st.mjs';

class SliderMock extends SignalEmitter {
    constructor() { super(); this._value = 0; }
    get value() { return this._value; }
    set value(v) { this._value = v; this.emit('notify::value'); }
}

export class QuickSlider extends SignalEmitter {
    constructor(props) {
        super();
        this._childBox = new St.BoxLayout();
        this._menuButton = new St.Button();
        this._childBox.add_child(this._menuButton);
        this._icon = {style: ''};
        this.slider = new SliderMock();
        this.visible = true;
        this.destroyed = false;
        this.menu = {
            header: null,
            items: [],
            closed: false,
            setHeader(icon, title, subtitle) { this.header = {icon, title, subtitle}; },
            addMenuItem(item) { this.items.push(item); },
            addSettingsAction(label, desktop) { this.items.push({label, desktop}); },
            close() { this.closed = true; },
        };
        this._init(props);
    }
    _init() {}
    get_child() { return this._childBox; }
    get_parent() { return this._parent || null; }
    destroy() {
        if (!this.destroyed) {
            this.destroyed = true;
            this.emit('destroy');
        }
    }
}
`);

    writeText(GLib.build_filenamev([mocksDir, 'extension.mjs']), `
export class Extension {
    constructor(meta) { this.metadata = meta || {uuid: 'night-light-slider@yuup.com'}; }
}
`);

    writeText(GLib.build_filenamev([mocksDir, 'main.mjs']), `
export const panel = {
    statusArea: {
        get quickSettings() {
            const h = globalThis.__NLS_HARNESS__;
            return {
                _brightness: {quickSettingsItems: h.brightnessItem ? [h.brightnessItem] : []},
                _volumeOutput: {quickSettingsItems: h.volumeOutputItem ? [h.volumeOutputItem] : []},
                _volumeInput: {quickSettingsItems: []},
                menu: {
                    _grid: h.grid,
                    insertItemBefore(item, sibling) {
                        item._parent = h.grid;
                        h.grid?.insert_child_below(item, sibling);
                    },
                    addItem(item) {
                        item._parent = h.grid;
                        h.grid?.add_child(item);
                    },
                },
            };
        },
    },
};
`);

    const rawSrc = readText(GLib.build_filenamev([repoRoot, 'extension.js']));
    const patchedSrc = rawSrc
        .replace("'gi://Clutter'", `'file://${mocksDir}/clutter.mjs'`)
        .replace("'gi://Gio'", `'file://${mocksDir}/gio.mjs'`)
        .replace("'gi://GLib'", `'file://${mocksDir}/glib.mjs'`)
        .replace("'gi://GObject'", `'file://${mocksDir}/gobject.mjs'`)
        .replace("'gi://St'", `'file://${mocksDir}/st.mjs'`)
        .replace("'resource:///org/gnome/shell/extensions/extension.js'", `'file://${mocksDir}/extension.mjs'`)
        .replace("'resource:///org/gnome/shell/ui/main.js'", `'file://${mocksDir}/main.mjs'`)
        .replace("'resource:///org/gnome/shell/ui/popupMenu.js'", `'file://${mocksDir}/popupMenu.mjs'`)
        .replace("'resource:///org/gnome/shell/ui/quickSettings.js'", `'file://${mocksDir}/quickSettings.mjs'`);

    const patchedPath = GLib.build_filenamev([tmpDir, 'extension.patched.mjs']);
    writeText(patchedPath, patchedSrc);

    const extMod = await import(`file://${patchedPath}`);
    const NightLightSliderExtension = extMod.default;
    const St = (await import(`file://${mocksDir}/st.mjs`)).default;

    runTest('Kelvin <-> slider math, clamping, readout, and hour formatting', () => {
        assertEq(extMod.kelvinToSlider(4700), 0.0, '4700K -> 0.0');
        assertEq(extMod.kelvinToSlider(1700), 1.0, '1700K -> 1.0');
        assertEq(extMod.kelvinToSlider(3200), 0.5, '3200K -> 0.5');
        assertEq(extMod.sliderToKelvin(0.0), 4700, '0.0 -> 4700K');
        assertEq(extMod.sliderToKelvin(1.0), 1700, '1.0 -> 1700K');
        assertEq(extMod.sliderToKelvin(NaN), 2700, 'NaN falls back to 2700K');
        assertEq(extMod.formatKelvinReadout(3400), '3400 K', 'formatted readout');
        assertEq(extMod.formatKelvinReadout(99999), '4700 K', 'high clamp');
        assertEq(extMod.formatKelvinReadout(-50), '1700 K', 'low clamp');
        assertEq(extMod.formatHour(20.5), '20:30', 'formatHour 20.5');
        assertEq(extMod.formatHour(NaN), '00:00', 'formatHour NaN safe');
    });

    runTest('Kelvin readout label updates live and quick reset-to-default works via readout button & submenu', () => {
        harness.reset();
        const grid = new St.BoxLayout();
        const brightnessItem = new St.BoxLayout();
        grid.add_child(brightnessItem);
        harness.grid = grid;
        harness.brightnessItem = brightnessItem;

        const ext = new NightLightSliderExtension();
        ext.enable();
        const sliderItem = ext._sliderItem;
        assert(sliderItem !== null, 'slider attached');
        assertEq(sliderItem._tempLabel.text, '2700 K', 'initial default readout 2700 K');
        assertEq(sliderItem._resetDefaultItem.sensitive, false, 'reset disabled when already at default');

        // Drag slider to 1700K (1.0) -> readout updates, Always-On held, reset enabled
        sliderItem.slider.value = 1.0;
        assertEq(sliderItem._tempLabel.text, '1700 K', 'readout updates to 1700 K');
        assertEq(harness.settingsValues['night-light-temperature'], 1700, 'GSettings updated to 1700');
        assertEq(harness.settingsValues['night-light-schedule-automatic'], false, 'Always-On holds manual temp');
        assertEq(sliderItem._resetDefaultItem.sensitive, true, 'reset enabled after change');

        // Click inline Kelvin readout button -> quick reset to 2700 K + automatic schedule!
        harness.proxyProps.DisabledUntilTomorrow = true;
        sliderItem._tempButton.emit('clicked');
        assertEq(sliderItem._tempLabel.text, '2700 K', 'readout reset to 2700 K');
        assertEq(harness.settingsValues['night-light-temperature'], 2700, 'temp reset to schema default');
        assertEq(harness.settingsValues['night-light-schedule-automatic'], true, 'schedule reset to automatic');
        assertEq(harness.proxyProps.DisabledUntilTomorrow, false, 'DisabledUntilTomorrow cleared');
        assertEq(sliderItem._resetDefaultItem.sensitive, false, 'reset insensitive again at default');

        // Adjust to 4000K via preset, then reset via submenu Reset to Default item
        sliderItem._presetItems[1].item.emit('activate');
        assertEq(sliderItem._tempLabel.text, '4000 K', 'preset applied 4000 K');
        sliderItem._resetDefaultItem.emit('activate');
        assertEq(sliderItem._tempLabel.text, '2700 K', 'submenu reset restored 2700 K');
        assertEq(harness.settingsValues['night-light-temperature'], 2700, 'GSettings restored');

        ext.disable();
    });

    runTest('zero leaked GSettings, DBusProxy, binding, or timer signals across lock/unlock cycles', () => {
        harness.reset();
        const grid = new St.BoxLayout();
        const brightnessItem = new St.BoxLayout();
        grid.add_child(brightnessItem);
        harness.grid = grid;

        const ext = new NightLightSliderExtension();

        // Cycle 1: disable while wait timer is still polling (brightness not ready yet)
        ext.enable();
        assertEq(harness.activeTimers.size, 1, 'wait timer pending');
        ext.disable();
        assertEq(harness.activeTimers.size, 0, 'wait timer removed on early disable');
        assertEq(harness.activeSignalCount(), 0, '0 signals leaked on early disable');

        // Cycle 2: attach slider, mutate GSettings externally, then lock/disable
        harness.brightnessItem = brightnessItem;
        ext.enable();
        assert(harness.activeSignalCount() > 0, 'GSettings & UI signals connected');
        assertEq(harness.activeBindings.size, 1, 'monitor property binding active');
        const settingsRef = harness.lastSettingsObj;
        assert(settingsRef._sigEntries.length === 5, '5 GSettings changed::* handlers connected');

        // Simulate lock screen -> disable()
        ext.disable();
        assertEq(harness.activeTimers.size, 0, '0 leaked timers after disable');
        assertEq(harness.activeBindings.size, 0, '0 leaked property bindings after disable');
        assertEq(settingsRef._sigEntries.length, 0, '0 leaked GSettings signals after disable');
        assertEq(harness.activeSignalCount(), 0, '0 total leaked GObject signals after disable');

        // Subsequent external GSettings mutation after disable MUST NOT crash or re-enable
        settingsRef.set_uint('night-light-temperature', 3400);

        // Cycle 3: unlock/re-enable + C-initiated 'destroy' signal cleanup check
        ext.enable();
        assertEq(ext._sliderItem._tempLabel.text, '3400 K', 'synced updated GSettings on unlock');
        const refItem = ext._sliderItem;
        const settingsRef2 = harness.lastSettingsObj;
        refItem.emit('destroy'); // Simulate C-side clutter_actor_destroy firing 'destroy' signal
        assertEq(settingsRef2._sigEntries.length, 0, 'C-initiated destroy disconnected GSettings');
        assertEq(harness.activeBindings.size, 0, 'C-initiated destroy unbound monitor property');
        ext.disable();
        refItem.destroy(); // idempotent double-destroy check
        assertEq(harness.activeSignalCount(), 0, '0 leaked signals after unlock/lock cycle');
        assertEq(harness.activeBindings.size, 0, '0 leaked bindings after 2nd cycle');
    });

    runTest('desktop PC without _brightness anchors below _volumeOutput, schedule clears DisabledUntilTomorrow, middle-click resets', () => {
        harness.reset();
        const grid = new St.BoxLayout();
        const volItem = new St.BoxLayout();
        const toggleTile = new St.BoxLayout();
        grid.add_child(volItem);
        grid.add_child(toggleTile);
        harness.grid = grid;
        harness.brightnessItem = null; // Desktop PC without laptop backlight slider
        harness.volumeOutputItem = volItem;

        const ext = new NightLightSliderExtension();
        ext.enable();
        assertEq(harness.activeTimers.size, 0, 'attaches immediately on desktop without 6s poll');
        assert(ext._sliderItem !== null, 'slider item created');
        // Inserted right after volItem and BEFORE toggleTile!
        assertEq(grid.get_child_at_index(1), ext._sliderItem, 'inserted below _volumeOutput before toggles');

        // Evening Schedule & Sunset to Sunrise both clear DisabledUntilTomorrow
        harness.proxyProps.DisabledUntilTomorrow = true;
        ext._sliderItem._manualScheduleItem.emit('activate');
        assertEq(harness.proxyProps.DisabledUntilTomorrow, false, 'Evening Schedule cleared DisabledUntilTomorrow');

        harness.proxyProps.DisabledUntilTomorrow = true;
        ext._sliderItem._autoScheduleItem.emit('activate');
        assertEq(harness.proxyProps.DisabledUntilTomorrow, false, 'Sunset to Sunrise cleared DisabledUntilTomorrow');

        // Middle-click on Kelvin readout button resets to default & stops event propagation
        ext._sliderItem.slider.value = 1.0; // 1700 K
        assertEq(ext._sliderItem._tempLabel.text, '1700 K', 'moved to 1700 K');
        const midRes = ext._sliderItem._tempButton.emit('button-press-event', {get_button: () => 2});
        assertEq(midRes, true, 'middle-click returns EVENT_STOP');
        assertEq(ext._sliderItem._tempLabel.text, '2700 K', 'middle-click reset to 2700 K');

        ext.disable();
        assertEq(harness.activeSignalCount(), 0, '0 leaked signals');
    });
} finally {
    rmRf(tmpDir);
}

print(`\nNight Light Slider test results: ${passed} passed, ${failed} failed.`);
if (failed > 0)
    system.exit(1);
