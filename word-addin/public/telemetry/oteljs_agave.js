/*
 * Telemetry stub for the bundled Office.js runtime.
 *
 * The runtime loads `telemetry/oteljs_agave.js` relative to office.js and then
 * reads `oteljs.DataCategories.*` while building log events. An incomplete stub is
 * worse than a 404: the runtime gets past the load step and then throws
 * "Cannot read properties of undefined (reading 'ProductServiceUsage')", which
 * aborts host initialisation and leaves Office.onReady pending forever.
 *
 * So the stub mirrors the oteljs surface this runtime actually touches:
 *   - DataCategories / SamplingPolicy / LogLevel / DiagnosticLevel: numeric enums
 *   - AgaveSink.createInstance(): the sink factory
 *   - make*DataField(): field builders used to assemble events
 *
 * The enums answer ANY property with a stable number. The runtime dereferences
 * category names that vary by Office build, and inventing a number is harmless
 * here (no telemetry is ever sent) while returning undefined crashes the pane.
 */
(function (global) {
  'use strict';

  function noop() {}

  /** Numeric enum that never returns undefined for a string key. */
  function makeEnum(seed) {
    var store = {};
    Object.keys(seed).forEach(function (key) { store[key] = seed[key]; });
    var next = Object.keys(store).length + 1;
    if (typeof Proxy === 'undefined') return store;
    return new Proxy(store, {
      get: function (target, key) {
        if (typeof key !== 'string') return target[key];
        if (!(key in target)) target[key] = next++;
        return target[key];
      },
      has: function () { return true; },
    });
  }

  function createSink() {
    return {
      sendLog: noop,
      addLog: noop,
      flush: noop,
      shutdown: noop,
      onEvent: noop,
    };
  }

  function field(key, value, type) {
    return { key: key, value: value, type: type };
  }

  var oteljs = {
    DataCategories: makeEnum({
      None: 0,
      Trace: 1,
      Exception: 2,
      Performance: 3,
      ProductServiceUsage: 4,
      ProductServiceQuality: 5,
      Reliability: 6,
      Supportability: 7,
      UserAction: 8,
      CriticalBusinessImpact: 9,
    }),
    SamplingPolicy: makeEnum({
      None: 0,
      CriticalBusinessImpact: 1,
      AlwaysOn: 2,
    }),
    LogLevel: makeEnum({ Error: 0, Warning: 1, Info: 2, Verbose: 3 }),
    DiagnosticLevel: makeEnum({ None: 0, Basic: 1, Full: 2 }),
    AgaveSink: { createInstance: createSink },
    makeStringDataField: function (k, v) { return field(k, v, 0); },
    makeDoubleDataField: function (k, v) { return field(k, v, 1); },
    makeBooleanDataField: function (k, v) { return field(k, v, 2); },
    makeInt64DataField: function (k, v) { return field(k, v, 3); },
    makeStringDataFieldArray: function (k, v) { return field(k, v, 4); },
    isInitialized: function () { return true; },
    initialize: noop,
  };

  global.oteljs = oteljs;
  // Some builds probe a bare `oteljs_agave` global.
  global.oteljs_agave = oteljs;
})(typeof window !== 'undefined' ? window : this);
