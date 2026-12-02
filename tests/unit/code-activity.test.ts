import { describe, expect, it } from 'vitest';
import { reduceActivity, runningLabel, startActivity, toolActivityLabel } from '@/lib/code-agent/activity';

describe('code agent live activity', () => {
  it('labels tools in the present tense', () => {
    expect(toolActivityLabel('write_file', '{"path":"src/App.tsx","content":"x"}')).toBe('Writing src/App.tsx');
    expect(toolActivityLabel('run_command', '{"command":"npx tsc --noEmit"}')).toBe('Running npx tsc --noEmit');
    expect(toolActivityLabel('check', '{}')).toBe('Type-checking and linting');
    expect(toolActivityLabel('mystery_tool', '{}', 'Doing a thing')).toBe('Doing a thing');
    expect(toolActivityLabel('mystery_tool', '{}')).toBe('mystery tool');
  });

  it('summarizes parallel calls', () => {
    const r = (id: string, name: string, label: string) => ({ id, name, label });
    expect(runningLabel([r('1', 'read_file', 'Reading a'), r('2', 'read_file', 'Reading b')])).toBe('Reading 2 files');
    expect(runningLabel([r('1', 'read_file', 'Reading a'), r('2', 'web_search', 'Searching the web')])).toBe('Reading a +1 more');
  });

  it('walks through phases as events arrive, with per-phase timing', () => {
    let a = startActivity('m1', 1000);
    expect(a.phase).toBe('connecting');
    a = reduceActivity(a, { t: 'sandbox', id: 's', kind: 'code', status: 'starting' }, 1100);
    expect(a.phase).toBe('sandbox');
    a = reduceActivity(a, { t: 'sandbox', id: 's', kind: 'code', status: 'ready' }, 1200);
    expect(a.phase).toBe('thinking');
    a = reduceActivity(a, { t: 'step', step: 1 }, 1300);
    expect(a).toMatchObject({ phase: 'thinking', step: 1, label: 'Thinking' });
    a = reduceActivity(a, { t: 'tool_start', id: 't1', name: 'read_file', args: '{"path":"a.ts"}' }, 2000);
    a = reduceActivity(a, { t: 'tool_start', id: 't2', name: 'read_file', args: '{"path":"b.ts"}' }, 2001);
    expect(a).toMatchObject({ phase: 'tools', label: 'Reading 2 files', since: 2000 });
    a = reduceActivity(a, { t: 'text', v: 'hi' }, 2100);
    expect(a.phase).toBe('tools'); // text while tools run does not hide them
    a = reduceActivity(a, { t: 'tool_end', id: 't1', ok: true }, 2500);
    expect(a.label).toBe('Reading b.ts');
    a = reduceActivity(a, { t: 'tool_end', id: 't2', ok: true }, 2600);
    expect(a).toMatchObject({ phase: 'thinking', toolsDone: 2, since: 2600 });
    a = reduceActivity(a, { t: 'step', step: 2 }, 2700);
    expect(a.label).toMatch(/next step/);
    a = reduceActivity(a, { t: 'text', v: 'Done' }, 3000);
    expect(a.phase).toBe('writing');
    a = reduceActivity(a, { t: 'approval', id: 'x', toolName: 'run_command', title: 't', detail: 'd', risk: 'low', approvalToken: 'tok' }, 3100);
    expect(a).toMatchObject({ phase: 'waiting', running: [] });
  });

  it('returns the same object for events that change nothing', () => {
    const a = startActivity('m1', 0);
    expect(reduceActivity(a, { t: 'usage', usage: { promptTokens: 1, completionTokens: 1 } })).toBe(a);
  });
});
