import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('e2b', () => ({ Sandbox: class {} }));

const { parseUiDump, formatUi, q } = await import('@/lib/sandbox/android/device');
const { summarizeGradleFailure } = await import('@/lib/sandbox/android/tools');
const { validateAndroidPath, checkAndroidFiles } = await import('@/lib/sandbox/android/paths');

const node = (attrs: Record<string, string>) =>
  `<node ${Object.entries({ text: '', 'resource-id': '', class: 'android.view.View', 'content-desc': '', clickable: 'false', enabled: 'true', focused: 'false', scrollable: 'false', ...attrs })
    .map(([k, v]) => `${k}="${v}"`)
    .join(' ')} />`;

describe('android UI tree', () => {
  it('keeps meaningful nodes, folds child labels into buttons, numbers them', () => {
    const xml = [
      node({ bounds: '[0,0][720,1280]' }),
      node({ text: 'Count: 1', class: 'android.widget.TextView', bounds: '[200,480][520,530]' }),
      node({ clickable: 'true', bounds: '[260,560][460,616]' }),
      node({ text: 'Increment', class: 'android.widget.TextView', bounds: '[300,570][420,606]' }),
      node({ text: 'A &amp; B', class: 'android.widget.EditText', clickable: 'true', focused: 'true', bounds: '[40,660][680,740]' }),
      node({ text: 'zero', bounds: '[10,10][10,10]' }),
    ].join('');
    const nodes = parseUiDump(xml);
    expect(nodes.map((n) => [n.n, n.text])).toEqual([
      [1, 'Count: 1'],
      [2, 'Increment'],
      [3, 'A & B'],
    ]);
    const text = formatUi(nodes, 'com.dllm.app');
    expect(text).toContain('[2] button "Increment" @360,588');
    expect(text).toContain('[3] textbox "A & B" (focused) @360,700');
    expect(formatUi([], 'com.dllm.app')).toMatch(/no visible elements/);
  });
});

describe('android helpers', () => {
  it('single-quotes shell arguments safely', () => {
    expect(q("it's; rm -rf /")).toBe(`'it'\\''s; rm -rf /'`);
  });

  it('summarizes Gradle failures without task noise', () => {
    const out = ['> Task :app:preBuild UP-TO-DATE', '> Task :app:compileDebugKotlin FAILED', 'e: file:///home/user/app/app/src/main/java/A.kt:3:1 Boom', '* What went wrong:', '> Compilation error.', '> Run with --stacktrace option'].join('\n');
    const s = summarizeGradleFailure(out);
    expect(s).toContain('e: app/src/main/java/A.kt:3:1 Boom');
    expect(s).toContain('> Compilation error.');
    expect(s).not.toMatch(/> Task |Run with/);
  });

  it('validates project paths', () => {
    expect(validateAndroidPath('app/src/main/java/com/dllm/app/MainActivity.kt')).toMatchObject({ ok: true });
    expect(validateAndroidPath('app/build/outputs/x.kt').ok).toBe(false);
    expect(validateAndroidPath('../etc/passwd.txt').ok).toBe(false);
    expect(validateAndroidPath('/abs/x.kt').ok).toBe(false);
    expect(validateAndroidPath('local.properties').ok).toBe(false);
    expect(validateAndroidPath('app/.hidden/x.kt').ok).toBe(false);
    expect(validateAndroidPath('app/src/main/res/drawable/icon.png').ok).toBe(false);
    expect(checkAndroidFiles({ 'app/build.gradle.kts': 'plugins {}' })).toBeNull();
    expect(checkAndroidFiles({ 'build/x.kt': '' })).toMatch(/Invalid file path/);
  });
});
