// Observed browser API calls. A call is evidence that a script used an API and
// nothing more: canvas, WebGL, audio, screen and navigator all have ordinary uses.
export const SIGNALS = {
  canvas_export: { label: "Canvas image export", interpretation: "Canvas exported as an image. Used by editors and charts, and by some fingerprinting scripts." },
  canvas_readback: { label: "Canvas pixel readback", interpretation: "Canvas pixels read back. Used for image processing, and by some fingerprinting scripts." },
  webgl_parameter_read: { label: "WebGL parameter read", interpretation: "Graphics capabilities read. Normal for 3D content, and used by some fingerprinting scripts." },
  audio_processing: { label: "Audio processing API", interpretation: "Audio nodes created. Normal for media, and used by some fingerprinting scripts." },
  cpu_cores_read: { label: "CPU core count", interpretation: "Logical processor count read. Used for performance tuning and device profiling." },
  device_memory_read: { label: "Device memory size", interpretation: "Approximate memory read. Used for performance tuning and device profiling." },
  platform_read: { label: "OS platform", interpretation: "Platform string read. Commonly used for compatibility checks." },
  plugins_read: { label: "Installed plugins", interpretation: "Plugin list read. Used for feature detection and device profiling." },
  languages_read: { label: "Language list", interpretation: "Preferred languages read. Commonly used for localization." },
  screen_size_read: { label: "Screen resolution", interpretation: "Screen size read. Commonly used for layout." },
  color_depth_read: { label: "Screen color depth", interpretation: "Color depth read. Used for display tuning and device profiling." },
  battery_read: { label: "Battery status", interpretation: "Battery status requested. Used for power saving and device profiling." },
  permission_query: { label: "Permission probing", interpretation: "A permission state was queried. Commonly used before asking for access." },
  geolocation_request: { label: "Geolocation request", interpretation: "Location was requested. The scanner grants no permission, so none was provided." },
  webrtc_data_channel: { label: "WebRTC data channel", interpretation: "A WebRTC channel was created. Used for calls and peer data." },
};
export const SIGNAL_TYPES = Object.keys(SIGNALS);

/**
 * Runs in every frame before site code. It must stay self-contained because it
 * is serialized into the page. The environment is read BEFORE hooks are added,
 * so the scanner's own reads are never reported as site activity.
 */
export function installSignalHooks() {
  const key = Symbol.for("privacy-lens");
  if (window[key]) return;
  let env = {};
  try {
    env = {
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      language: navigator.language,
      screen: `${screen.width}x${screen.height}`,
      viewport: `${innerWidth}x${innerHeight}`,
      platform: navigator.platform,
    };
  } catch {}
  const calls = new Map();
  const supported = {};
  Object.defineProperty(window, key, { value: { env, calls, supported }, enumerable: false });

  const mark = (type) => {
    // The first web URL in the stack is the script that made the call.
    let caller = null;
    try {
      const found = /https?:\/\/[^\s)]+/.exec(new Error().stack || "");
      if (found) caller = new URL(found[0]).hostname;
    } catch {}
    const id = type + "|" + caller;
    if (!calls.has(id)) calls.set(id, { type, caller });
  };
  const method = (type, owner, name) => {
    try {
      const original = owner && owner.prototype[name];
      if (typeof original !== "function") { supported[type] ||= false; return; }
      owner.prototype[name] = { [name](...args) { mark(type); return original.apply(this, args); } }[name];
      supported[type] = true;
    } catch { supported[type] ||= false; }
  };
  const getter = (type, owner, name) => {
    try {
      const d = owner && Object.getOwnPropertyDescriptor(owner.prototype, name);
      if (!d || !d.get) { supported[type] ||= false; return; }
      Object.defineProperty(owner.prototype, name, { ...d, get() { mark(type); return d.get.call(this); } });
      supported[type] = true;
    } catch { supported[type] ||= false; }
  };

  method("canvas_export", window.HTMLCanvasElement, "toDataURL");
  method("canvas_export", window.HTMLCanvasElement, "toBlob");
  method("canvas_readback", window.CanvasRenderingContext2D, "getImageData");
  method("webgl_parameter_read", window.WebGLRenderingContext, "getParameter");
  method("webgl_parameter_read", window.WebGL2RenderingContext, "getParameter");
  method("audio_processing", window.BaseAudioContext, "createDynamicsCompressor");
  method("audio_processing", window.BaseAudioContext, "createOscillator");
  getter("cpu_cores_read", window.Navigator, "hardwareConcurrency");
  getter("device_memory_read", window.Navigator, "deviceMemory");
  getter("platform_read", window.Navigator, "platform");
  getter("plugins_read", window.Navigator, "plugins");
  getter("languages_read", window.Navigator, "languages");
  getter("screen_size_read", window.Screen, "width");
  getter("screen_size_read", window.Screen, "height");
  getter("color_depth_read", window.Screen, "colorDepth");
  method("battery_read", window.Navigator, "getBattery");
  method("permission_query", window.Permissions, "query");
  method("geolocation_request", window.Geolocation, "getCurrentPosition");
  method("geolocation_request", window.Geolocation, "watchPosition");
  method("webrtc_data_channel", window.RTCPeerConnection, "createDataChannel");
}

/** Runs in a frame to read back what the hooks recorded. */
export function readSignalHooks() {
  const state = window[Symbol.for("privacy-lens")];
  return state ? { env: state.env, calls: [...state.calls.values()], supported: state.supported } : null;
}

/**
 * Collect from every frame. Works with Puppeteer and Playwright pages, which
 * share the frame interface used here.
 */
export async function collectSignals(page) {
  const main = page.mainFrame();
  const mainState = await main.evaluate(readSignalHooks);
  if (!mainState) throw new Error("signal hooks were not installed");
  const signals = new Map();
  let unreadableFrames = 0;
  for (const frame of page.frames()) {
    const state = frame === main ? mainState : await frame.evaluate(readSignalHooks).catch(() => null);
    if (!state) { unreadableFrames++; continue; }
    const evidenceSource = frame === main ? "main_frame" : "embedded_frame";
    for (const { type, caller } of state.calls) {
      signals.set([type, evidenceSource, caller].join("|"), { type, evidenceSource, callerHost: caller });
    }
  }
  return {
    environment: mainState.env,
    signals: [...signals.values()],
    unsupported: SIGNAL_TYPES.filter((t) => !mainState.supported[t]),
    unreadableFrames,
  };
}
