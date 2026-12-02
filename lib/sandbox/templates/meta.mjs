// Template facts other workstreams depend on (paths, ports, names). Plain ESM so both the
// app (via ./index.ts) and scripts/build-templates.ts (node --experimental-strip-types) can
// import it. Keep in sync with lib/sandbox/policy.ts (template names and resources).

/** Bump when a template's contents change; builds are tagged `v<TEMPLATE_VERSION>-<buildDate>`. */
export const TEMPLATE_VERSION = '3';

export const VITE_TEMPLATE = Object.freeze({
  name: 'dllm-vite-react',
  cpuCount: 2,
  memoryMB: 2048,
  /** Project root, owned by `user`. */
  appDir: '/home/user/app',
  port: 5173,
  /** Dev server stdout+stderr (workstream 2A dev_logs tool reads it). */
  logFile: '/home/user/.dllm/vite.log',
  /** Type check + production build, exit code != 0 on errors. */
  checkCommand: 'npm run check',
  /** Restart the dev server (e.g. after the agent edits vite.config.ts or installs packages). */
  devCommand: 'cd /home/user/app && npm run dev > /home/user/.dllm/vite.log 2>&1',
});

export const DESKTOP_TEMPLATE = Object.freeze({
  name: 'dllm-desktop',
  cpuCount: 2,
  memoryMB: 4096,
  /** Browser driver CLI: `bdrv <base64url(JSON)>` (docs/v3/CONTRACTS.md). */
  driver: '/usr/local/bin/bdrv',
  driverDir: '/opt/bdrv',
  chromeProfile: '/home/user/.chrome',
  cdpPort: 9222,
  novncPort: 6080,
});

export const NEXT_TEMPLATE = Object.freeze({
  name: 'dllm-nextjs',
  cpuCount: 2,
  memoryMB: 4096,
  appDir: '/home/user/app',
  port: 3000,
  logFile: '/home/user/.dllm/next.log',
  devCommand: 'cd /home/user/app && npx next dev --turbopack -H 0.0.0.0 -p 3000 > /home/user/.dllm/next.log 2>&1',
});

/**
 * dllm-android-builder: JDK 17 + Android SDK 35 + Gradle with a Kotlin/Compose
 * starter whose dependencies are cached and whose Gradle daemon is warm in the
 * snapshot. Apps run on E2B's stock `android-16` template (see ANDROID_DEVICE).
 */
export const ANDROID_BUILDER_TEMPLATE = Object.freeze({
  name: 'dllm-android-builder',
  cpuCount: 4,
  memoryMB: 6144,
  appDir: '/home/user/app',
  sdkDir: '/opt/android-sdk',
  gradleVersion: '8.11.1',
  apkPath: '/home/user/app/app/build/outputs/apk/debug/app-debug.apk',
  buildLog: '/home/user/.dllm/gradle.log',
  applicationId: 'com.dllm.app',
});

/** E2B's prebuilt Android 16 (redroid) template: Android is booted at create, adb on 127.0.0.1:5555. */
export const ANDROID_DEVICE = Object.freeze({
  template: 'android-16',
  adbSerial: '127.0.0.1:5555',
  width: 720,
  height: 1280,
  /** Live view / input server started by us inside the device sandbox. */
  streamPort: 8090,
});

/** Directory for dLLM files inside every sandbox (logs, driver state). */
export const DLLM_DIR = '/home/user/.dllm';
