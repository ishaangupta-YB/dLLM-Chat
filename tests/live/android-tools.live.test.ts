// Live: drives the Android tools against real E2B sandboxes (no model).
// Run: SANDBOX_KEY=... SANDBOX_TOKEN_SECRET=... npx vitest run --config tests/live/vitest.live.config.ts android
import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

describe('android tools (live)', () => {
  it('writes, builds, runs, reads the screen, taps, and survives a compile error', async () => {
    const { Sandbox } = await import('e2b');
    const { createAndroidTools, newAndroidState } = await import('@/lib/sandbox/android/tools');
    const { bootDevice, deviceUrls } = await import('@/lib/sandbox/android/device');
    const apiKey = process.env.SANDBOX_KEY!;
    const md = { app: 'dllm-chat-live-test' };
    const builder = await Sandbox.create('dllm-android-builder', { apiKey, timeoutMs: 8 * 60_000, metadata: md });
    let device: InstanceType<typeof Sandbox> | null = null;
    const events: { t: string }[] = [];
    const state = newAndroidState();
    const tools = createAndroidTools({
      builder,
      state,
      emit: (e) => events.push(e),
      device: async () => {
        if (!device) {
          device = await Sandbox.create('android-16', { apiKey, timeoutMs: 8 * 60_000, metadata: md });
          await bootDevice(device);
        }
        return device;
      },
    });
    const t = Object.fromEntries(tools.map((x) => [x.name, x]));
    const ctx = { signal: new AbortController().signal, emit: () => {}, pause: () => {} };
    const call = async (name: string, args: Record<string, unknown> = {}) => (await t[name].execute(args, ctx)).content;
    const log = (k: string, v: string) => console.log(`--- ${k}\n${v.slice(0, 900)}`);

    try {
    log('list_files', await call('list_files'));
    await call('write_file', {
      path: 'app/src/main/java/com/dllm/app/MainActivity.kt',
      content: `package com.dllm.app

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent { MaterialTheme { Surface { Counter() } } }
    }
}

@Composable
fun Counter() {
    var n by rememberSaveable { mutableIntStateOf(0) }
    var name by rememberSaveable { mutableStateOf("") }
    Column(Modifier.fillMaxSize().padding(24.dp), verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
        Text("Count: $n", style = MaterialTheme.typography.headlineMedium)
        Button(onClick = { n++ }) { Text("Increment") }
        OutlinedTextField(value = name, onValueChange = { name = it }, label = { Text("Name") })
        Text("Hello $name")
    }
}
`,
    });
    await call('write_file', { path: 'app/src/main/java/com/dllm/app/Broken.kt', content: 'package com.dllm.app\n\nfun broken(): Int = "nope"\n' });
    const bad = await call('gradle_build');
    log('gradle_build (broken)', bad);
    expect(bad).toMatch(/BUILD FAILED/);
    expect(bad).toMatch(/Broken\.kt/);
    await call('delete_file', { path: 'app/src/main/java/com/dllm/app/Broken.kt' });
    const run = await call('run_app');
    log('run_app', run);
    expect(run).toMatch(/App is running/);
    expect(run).toMatch(/Count: 0/);
    expect(events.some((e) => e.t === 'artifact')).toBe(true);
    const btn = state.ui.find((n) => /Increment/.test(n.text) || /Increment/.test(n.desc));
    const afterTap = await call('android_tap', btn ? { element: btn.n } : { x: 360, y: 620 });
    log('android_tap', afterTap);
    expect(afterTap).toMatch(/Count: 1/);
    const field = state.ui.find((n) => n.editable);
    const typed = await call('android_type', { text: "Ada Lovelace's app", element: field?.n });
    log('android_type', typed);
    expect(typed).toMatch(/Hello Ada Lovelace's app/);
    log('logcat', await call('logcat', { mode: 'app' }));
    const urls = deviceUrls(device!);
    const frame = await fetch(urls.frameUrl, { signal: AbortSignal.timeout(20_000) });
    console.log('frame', frame.status, frame.headers.get('content-type'));
    expect(frame.status).toBe(200);
    console.log('file events', events.filter((e) => e.t === 'file').length, 'log events', events.filter((e) => e.t === 'log').length);
    expect(bad).not.toMatch(/> Task /);
    } finally {
      await Promise.all([builder.kill().catch(() => {}), (device as unknown as { kill: () => Promise<void> } | null)?.kill().catch(() => {})]);
    }
  }, 600_000);
});
