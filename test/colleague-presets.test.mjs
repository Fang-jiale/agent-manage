import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { colleaguePresets } from '../static/colleague-presets.js';
import { colleaguePresets as portraitOptions, presetForAgent } from '../static/agent-colleague.js';

const LABELS = ['银发工装', '紫发连帽', '棕发眼镜', '蓝发机能', '银发长发', '暖棕卷发',
    '粉发短款', '黑发机能', '浅金眼镜', '墨绿双辫', '赤发马甲', '紫发短款'];
const GENDERS = ['male', 'female', 'male', 'male', 'female', 'female',
    'female', 'male', 'male', 'female', 'male', 'female'];

test('the picker exposes exactly twelve immutable local characters with no personal-name defaults', () => {
    const presets = colleaguePresets();
    assert.equal(presets.length, 12);
    assert.equal(portraitOptions(), presets);
    assert.equal(new Set(presets.map(preset => preset.id)).size, 12);
    assert.ok(Object.isFrozen(presets));
    for (const [index, preset] of presets.entries()) {
        const number = String(index + 1).padStart(2, '0');
        assert.equal(preset.id, `chibi-${number}`);
        assert.equal(preset.label, LABELS[index]);
        assert.ok(Object.isFrozen(preset));
        assert.ok(Object.isFrozen(preset.poses));
    }
    assert.throws(() => { presets[0].sheet = 'https://untrusted.invalid/face.webp'; }, TypeError);
    assert.throws(() => { presets[0].poses.raised = 42; }, TypeError);
    assert.throws(() => { presets[0].gender = 'female'; }, TypeError);
    assert.throws(() => { presets[0].label = '另一个名字'; }, TypeError);
    assert.throws(() => { presets.push({ id: 'custom' }); }, TypeError);
});

test('character metadata matches the reviewed sheet order and contains exactly six male and six female presets', () => {
    const presets = colleaguePresets();
    assert.deepEqual(presets.map(preset => preset.gender), GENDERS);
    assert.deepEqual(presets.map(preset => preset.label), LABELS);
    assert.equal(new Set(presets.map(preset => preset.label)).size, 12);
    for (const preset of presets) assert.ok(['male', 'female'].includes(preset.gender));
    assert.equal(presets.filter(preset => preset.gender === 'male').length, 6);
    assert.equal(presets.filter(preset => preset.gender === 'female').length, 6);
});

test('four flat 3x3 sheets cover all thirty-six character and pose cells exactly once', () => {
    const cells = new Set();
    const sheets = new Set();
    for (const [index, preset] of colleaguePresets().entries()) {
        assert.match(preset.sheet, /^\/static\/avatar-chibi-v1-0[1-4]\.webp$/);
        assert.equal(preset.sheet, `/static/avatar-chibi-v1-${String(Math.floor(index / 3) + 1).padStart(2, '0')}.webp`);
        assert.equal(preset.column, index % 3);
        assert.equal(preset.columns, 3);
        assert.equal(preset.rows, 3);
        assert.deepEqual(preset.poses, { neutral: 0, working: 1, raised: 2 });
        sheets.add(preset.sheet);
        for (const row of Object.values(preset.poses)) cells.add(`${preset.sheet}:${preset.column}:${row}`);
    }
    assert.equal(sheets.size, 4);
    assert.equal(cells.size, 36);
});

test('default choices depend only on stable identity and explicit choices are strict manifest IDs', () => {
    const original = { id: 'agent-a', name: 'Code Product' };
    const expected = presetForAgent(original);
    assert.equal(expected.id, 'chibi-05');
    assert.equal(presetForAgent({ id: 'agent-b' }).id, 'chibi-02');
    assert.equal(presetForAgent({ id: 'server-42' }).id, 'chibi-04');
    assert.equal(presetForAgent({ ...original, name: 'New name', nickname: 'My assistant',
        brandName: 'Different product', platform: { hostname: 'Another terminal' } }), expected);
    assert.equal(presetForAgent({ agent_id: 'agent-a' }), expected);
    assert.equal(presetForAgent({ name: 'A' }), presetForAgent({ name: 'B' }));
    assert.equal(presetForAgent(original, expected.id), expected);
    for (const value of [undefined, null, '', 'CHIBI-01', ' chibi-01 ', 'chibi-00', 'chibi-13',
        '__proto__', new String('chibi-01'), { id: 'chibi-01' }, Symbol('chibi-01')]) {
        assert.equal(presetForAgent(original, value), expected);
    }
    const selected = new Set(Array.from({ length: 300 }, (_, index) => presetForAgent({ id: `stable-agent-${index}` }).id));
    assert.equal(selected.size, 12);
});

test('portrait and manifest modules contain no browser state, random choices, timers or network access', async () => {
    for (const name of ['agent-colleague.js', 'colleague-presets.js']) {
        const source = await readFile(new URL(`../static/${name}`, import.meta.url), 'utf8');
        assert.doesNotMatch(source, /\b(?:window|document|localStorage|sessionStorage|indexedDB|fetch|XMLHttpRequest|setInterval|setTimeout|requestAnimationFrame)\s*[.(]/);
        assert.doesNotMatch(source, /\b(?:Math\.random|Date\.now)\s*\(/);
        assert.doesNotMatch(source, /https?:\/\//);
    }
});
