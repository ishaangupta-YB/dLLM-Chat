import { describe, expect, it } from 'vitest';
import { isSnapshotPath, validateSandboxFiles, validateSandboxPath, VITE_LIMITS } from '@/lib/sandbox/code/paths';
import { shellJoin, shellQuote, stripAnsi, tail, tokenizeCommand } from '@/lib/sandbox/code/shell';
import { commandDecision, packagesNeedApproval, parsePackageSpec } from '@/lib/sandbox/code/policy';
import { emitLog, newLogBudget, createLogStreamer } from '@/lib/sandbox/code/logs';
import { LOG_EVENT_MAX_CHARS, LOG_EVENTS_MAX, type ChatStreamEvent } from '@/lib/chat/protocol';

describe('validateSandboxPath', () => {
  it.each(['src/App.tsx', 'src/components/Button.tsx', 'index.html', 'package.json', 'vite.config.ts', 'src/lib/util.mjs', './src/main.tsx'])(
    'accepts %s',
    (p) => {
      const r = validateSandboxPath(p);
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.path).toBe(p.replace(/^\.\//, ''));
    },
  );

  it.each([
    ['/etc/passwd.txt', /relative/],
    ['../secret.ts', /\.\./],
    ['src/../../x.ts', /\.\./],
    ['node_modules/react/index.js', /off limits/],
    ['src/node_modules/x.js', /off limits/],
    ['dist/index.js', /off limits/],
    ['.git/config.json', /segment/],
    ['.env', /Environment/],
    ['.env.local', /Environment/],
    ['src/.env.json', /segment|Environment/],
    ['src\\App.tsx', /forward/],
    ['image.png', /Unsupported/],
    ['src/App', /Unsupported/],
    ['C:/x.ts', /relative/],
  ])('rejects %s', (p, re) => {
    const r = validateSandboxPath(p);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(re);
  });

  it('forbids writing lockfiles but allows reading them', () => {
    expect(validateSandboxPath('package-lock.json').ok).toBe(true);
    expect(validateSandboxPath('package-lock.json', { write: true }).ok).toBe(false);
  });

  it('rejects non-strings', () => {
    expect(validateSandboxPath(42).ok).toBe(false);
  });

  it('picks snapshot paths', () => {
    expect(isSnapshotPath('src/App.tsx')).toBe(true);
    expect(isSnapshotPath('tsconfig.app.json')).toBe(true);
    expect(isSnapshotPath('vite.config.ts')).toBe(true);
    expect(isSnapshotPath('README.md')).toBe(false);
    expect(isSnapshotPath('public/vite.svg')).toBe(false);
  });

  it('validates mirror files with the vite limits', () => {
    expect(validateSandboxFiles({ 'src/App.tsx': 'x' }).ok).toBe(true);
    expect(validateSandboxFiles({ 'node_modules/a.js': 'x' }).ok).toBe(false);
    const many = Object.fromEntries(Array.from({ length: VITE_LIMITS.maxFiles + 1 }, (_, i) => [`src/f${i}.ts`, '']));
    expect(validateSandboxFiles(many).ok).toBe(false);
    const ok = Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`src/f${i}.ts`, '']));
    expect(validateSandboxFiles(ok).ok).toBe(true);
  });
});

describe('shellQuote / tokenizeCommand', () => {
  it('quotes dangerous arguments', () => {
    expect(shellQuote('abc')).toBe('abc');
    expect(shellQuote('')).toBe("''");
    expect(shellQuote('a b')).toBe("'a b'");
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
    expect(shellQuote('$(rm -rf /)')).toBe("'$(rm -rf /)'");
    expect(shellQuote('`id`')).toBe("'`id`'");
    expect(shellQuote('a;b')).toBe("'a;b'");
    expect(shellJoin(['npm', 'install', '@scope/pkg@1.2.3'])).toBe('npm install @scope/pkg@1.2.3');
  });

  it('tokenizes simple commands and quotes', () => {
    expect(tokenizeCommand('npx tsc --noEmit')).toEqual({ ok: true, argv: ['npx', 'tsc', '--noEmit'] });
    expect(tokenizeCommand(`cat "src/my file.ts" 'a b'`)).toEqual({ ok: true, argv: ['cat', 'src/my file.ts', 'a b'] });
    expect(tokenizeCommand(`echo ''`)).toEqual({ ok: true, argv: ['echo', ''] });
    expect(tokenizeCommand(`echo 'a;b|c'`)).toEqual({ ok: true, argv: ['echo', 'a;b|c'] });
  });

  it.each(['ls; rm -rf /', 'cat x | sh', 'echo $(id)', 'echo `id`', 'ls > out', 'a && b', 'ls *', 'echo $HOME', 'echo "$HOME"', 'ls\nrm', 'cat ~/.ssh', "echo 'open"])(
    'rejects %j',
    (cmd) => {
      expect(tokenizeCommand(cmd).ok).toBe(false);
    },
  );

  it('round-trips: quoted argv is exactly what was tokenized', () => {
    const t = tokenizeCommand(`node -e 'console.log("hi; there")'`);
    expect(t.ok).toBe(true);
    if (t.ok) expect(shellJoin(t.argv)).toBe(`node -e 'console.log("hi; there")'`);
  });

  it('strips ANSI and keeps the tail', () => {
    expect(stripAnsi('\u001b[31merror\u001b[0m TS2322')).toBe('error TS2322');
    expect(tail('abcdef', 3)).toMatch(/def$/);
    expect(tail('abc', 3)).toBe('abc');
  });
});

describe('commandDecision', () => {
  const argv = (s: string) => {
    const t = tokenizeCommand(s);
    if (!t.ok) throw new Error(t.error);
    return t.argv;
  };
  it.each(['npm run build', 'npm run check', 'npm run lint -- --fix', 'npm ls', 'npm ls react --depth=0', 'npx vite build', 'npx tsc --noEmit', 'npx tsc -p tsconfig.app.json', 'ls', 'ls -la src', 'cat src/App.tsx', 'head -n 20 src/main.tsx', 'pwd'])(
    'allows %s',
    (cmd) => expect(commandDecision(argv(cmd)).kind).toBe('allow'),
  );
  it.each(['rm -rf src', 'curl https://example.com', 'node -e 1', 'npm install left-pad', 'npx create-react-app x', 'cat /etc/passwd', 'cat ../x.ts', 'ls node_modules', 'npm run build extra', 'npx vite --config /tmp/x.ts', 'bash -c ls', 'sudo ls', 'npm exec foo'])(
    'asks for %s',
    (cmd) => expect(commandDecision(argv(cmd)).kind).toBe('approve'),
  );
});

describe('package specs', () => {
  it.each(['react', 'zustand@5.0.1', '@tanstack/react-query', '@scope/pkg@^1.2.3', 'date-fns@~4.1', 'lodash.debounce', 'three@latest', 'x@1'])('accepts %s', (s) => {
    expect(parsePackageSpec(s).ok).toBe(true);
  });
  it('splits name and version', () => {
    expect(parsePackageSpec('@scope/pkg@^1.2.3')).toEqual({ ok: true, pkg: { name: '@scope/pkg', version: '^1.2.3', spec: '@scope/pkg@^1.2.3' } });
  });
  it.each(['', 'React', '../evil', 'git+https://github.com/a/b', 'https://x.com/a.tgz', 'file:../x', 'a b', '-g', '--save-dev', 'pkg@>=1 <2', 'pkg@$(id)', 'github:a/b', '.hidden', '_under', 'x'.repeat(215), '@scope/', 'pkg@'])(
    'rejects %j',
    (s) => expect(parsePackageSpec(s).ok).toBe(false),
  );
  it('needs approval at or below 1000 weekly downloads and on lookup failure', () => {
    expect(
      packagesNeedApproval([
        { name: 'a', downloads: 5_000_000 },
        { name: 'b', downloads: 1000 },
        { name: 'c', downloads: 1001 },
        { name: 'd', downloads: null },
        { name: 'e', downloads: 0 },
      ]),
    ).toEqual(['b', 'd', 'e']);
  });
});

describe('log events', () => {
  it('splits into chunks of at most LOG_EVENT_MAX_CHARS and caps the run at LOG_EVENTS_MAX', () => {
    const events: ChatStreamEvent[] = [];
    const budget = newLogBudget();
    emitLog(budget, (e) => events.push(e), 'stdout', 'x'.repeat(LOG_EVENT_MAX_CHARS * 2 + 5));
    expect(events).toHaveLength(3);
    for (const e of events) if (e.t === 'log') expect(e.v.length).toBeLessThanOrEqual(LOG_EVENT_MAX_CHARS);
    for (let i = 0; i < LOG_EVENTS_MAX * 2; i++) emitLog(budget, (e) => events.push(e), 'stderr', 'line\n');
    expect(events).toHaveLength(LOG_EVENTS_MAX);
    const last = events[events.length - 1];
    expect(last.t === 'log' && last.v).toMatch(/log limit/);
  });

  it('strips ANSI codes', () => {
    const events: ChatStreamEvent[] = [];
    emitLog(newLogBudget(), (e) => events.push(e), 'stdout', '\u001b[32mok\u001b[0m');
    expect(events).toEqual([{ t: 'log', stream: 'stdout', v: 'ok' }]);
  });

  it('streamer coalesces small writes', () => {
    const events: ChatStreamEvent[] = [];
    const s = createLogStreamer(newLogBudget(), (e) => events.push(e), 10_000);
    for (let i = 0; i < 50; i++) s.push('stdout', 'a');
    s.push('stderr', 'err');
    expect(events).toHaveLength(0);
    s.close();
    expect(events).toEqual([
      { t: 'log', stream: 'stdout', v: 'a'.repeat(50) },
      { t: 'log', stream: 'stderr', v: 'err' },
    ]);
  });
});
