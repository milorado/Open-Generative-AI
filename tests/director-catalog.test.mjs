// Director catalog (genre / camera / film / era / speed ramp picks compiled into
// the prompt) and cast @mentions resolved from Library items. No network.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DIRECTOR_AXES, CAMERA_MOVES, ERA_DECADES, SPEED_RAMPS, EMPTY_DIRECTION,
  pickGenre, directorDirection, directionText, directedPrompt, directionSummary, normalizeDirection, cameraText,
  eraDecade, eraGrade, clampEra, rampSpeed, compileSentences,
} from '../packages/studio/src/director/catalog.js';
import {
  castFromLibrary, castKindFromTags, withCastTag, castNameProblem, falFetchable,
  findMentions, mentioned, mentionQuery, mentionMatches, plainText, allocate, resolveCast, refUrls,
} from '../packages/studio/src/cast/mentions.js';
import { VISUAL } from '../lib/director/guidance.js';

// ─── Director catalog ───────────────────────────────────────────────────────

test('every axis has a silent auto option and unique ids', () => {
  for (const axis of DIRECTOR_AXES) {
    assert.equal(axis.options[0].id, 'auto', axis.id);
    assert.equal(axis.options[0].text, '', axis.id);
    assert.equal(new Set(axis.options.map((o) => o.id)).size, axis.options.length, axis.id);
  }
  for (const list of [CAMERA_MOVES, SPEED_RAMPS]) assert.equal(new Set(list.map((o) => o.id)).size, list.length);
});

test('genre presets only set options that exist', () => {
  const genre = DIRECTOR_AXES.find((a) => a.id === 'genre');
  for (const opt of genre.options) {
    for (const [axisId, optionId] of Object.entries(opt.sets || {})) {
      const axis = DIRECTOR_AXES.find((a) => a.id === axisId);
      assert.ok(axis, `${opt.id} sets unknown axis ${axisId}`);
      assert.ok(axis.options.some((o) => o.id === optionId), `${opt.id} sets unknown ${axisId}:${optionId}`);
    }
  }
});

test('fragments follow the house prompt rules', () => {
  // guidance.js VISUAL: no camera, lens or film-stock brand names; camera moves are physical ("never zoom").
  assert.match(VISUAL, /no camera, lens or film-stock brand names/);
  const texts = [
    ...DIRECTOR_AXES.flatMap((a) => a.options.map((o) => o.text)),
    ...CAMERA_MOVES.map((m) => m.text), ...ERA_DECADES.map((d) => d.text), ...SPEED_RAMPS.map((r) => r.text),
  ];
  for (const t of texts) {
    assert.doesNotMatch(t, /\b(kodak|fuji|ilford|cinestill|arri|alexa|red|panavision|cooke|zeiss|imax)\b/i, t);
    assert.doesNotMatch(t, /\bzoom/i, t);
    assert.doesNotMatch(t, /\d+(\.\d+)?:1\b/, t);
  }
});

test('picking a genre sets its axes and keeps the others', () => {
  const axes = pickGenre({ framing: 'close', light: 'golden' }, 'noir');
  assert.deepEqual(axes, { framing: 'close', light: 'chiaroscuro', film: 'bw', look: 'noir', grade: 'mono', genre: 'noir' });
  assert.deepEqual(pickGenre({ light: 'golden' }, 'auto'), { light: 'golden', genre: 'auto' });
});

test('direction compiles in axis order, then the era decade', () => {
  const d = { axes: { grade: 'teal', genre: 'action', camera: 'nope' }, era: 1984, move: 'push-in', ramp: 'impact' };
  const look = directorDirection(d);
  assert.equal(look.length, 3);
  assert.match(look[0], /^high-octane action/);
  assert.match(look[1], /teal and orange/);
  assert.match(look[2], /^1980s look/);
  const video = directionText(d);
  assert.match(video, /^The camera pushes in slowly/);
  assert.match(video, /High-octane action film, kinetic momentum, debris and speed, bodies in motion, teal and orange color grade, 1980s look, .*\. Speed ramp:/);
  const still = directionText(d, { video: false });
  assert.doesNotMatch(still, /camera pushes|Speed ramp/);
  assert.match(still, /^High-octane action film/);
  assert.equal(directionText(EMPTY_DIRECTION), '');
});

test('the direction goes after the prompt on its own paragraph; the prompt is never rewritten', () => {
  const d = { axes: { light: 'moon' }, era: null, move: 'free', ramp: 'linear' };
  assert.equal(directedPrompt('  A keeper on a pier.  ', d), 'A keeper on a pier.\n\nCold blue moonlight, silver rim light.');
  assert.equal(directedPrompt('A keeper on a pier.', EMPTY_DIRECTION), 'A keeper on a pier.');
  assert.equal(directedPrompt('A keeper on a pier.', null), 'A keeper on a pier.');
  assert.equal(directedPrompt('', d), 'Cold blue moonlight, silver rim light.');
});

test('summary labels and normalizing a saved direction', () => {
  const d = { axes: { genre: 'noir', light: 'chiaroscuro', bogus: 'x', grade: 'nope' }, era: 1971, move: 'whip-pan', ramp: 'bullet' };
  assert.deepEqual(directionSummary(d), ['Noir', 'Chiaroscuro', '1970s', 'Whip Pan', 'Bullet time']);
  assert.deepEqual(directionSummary(d, { video: false }), ['Noir', 'Chiaroscuro', '1970s']);
  assert.deepEqual(normalizeDirection(d), { axes: { genre: 'noir', light: 'chiaroscuro' }, era: 1971, move: 'whip-pan', ramp: 'bullet' });
  assert.deepEqual(normalizeDirection({ era: null, move: 'gone', ramp: 7 }), EMPTY_DIRECTION);
  assert.deepEqual(normalizeDirection(undefined), EMPTY_DIRECTION);
});

test('a picked lens, focal length or aperture replaces that part of a camera preset', () => {
  const camera = DIRECTOR_AXES.find((a) => a.id === 'camera');
  const preset = (id) => camera.options.find((o) => o.id === id);
  // Nothing picked on the rig axes: the preset reads exactly as before.
  for (const o of camera.options) assert.equal(cameraText(o, {}), o.text, o.id);
  assert.equal(cameraText(preset('tele'), { focal: 'auto' }), preset('tele').text);
  assert.equal(cameraText(preset('large-format'), { focal: '24' }),
    'shot on a large-format digital cinema camera, aperture f/2, shallow depth of field');
  assert.equal(cameraText(preset('anamorphic'), { lens: 'vintage', focal: '85' }), '');
  assert.equal(cameraText(preset('16mm'), { focal: '24' }), preset('16mm').text, 'a body-only preset keeps its words');

  const look = directorDirection({ axes: { camera: 'tele', focal: '24', aperture: '11' } });
  assert.deepEqual(look, ['24mm wide-angle lens, environmental framing', 'aperture f/11, deep focus, everything sharp']);
  assert.doesNotMatch(look.join(' '), /135mm|creamy/, 'the preset no longer names a second lens');
  // Every part of a split preset is one of its own words, and names a rig axis or the body.
  for (const o of camera.options.filter((x) => x.parts)) {
    for (const [part, words] of o.parts) {
      assert.ok(['body', 'lens', 'focal', 'aperture'].includes(part), `${o.id}: ${part}`);
      assert.ok(words.trim(), o.id);
    }
  }
});

test('angle is its own axis; a saved Framing angle moves there', () => {
  const look = directorDirection({ axes: { framing: 'close', angle: 'low' } });
  assert.deepEqual(look, ['close-up on the face', 'low-angle shot looking up, heroic']);
  assert.deepEqual(normalizeDirection({ axes: { framing: 'low' } }).axes, { angle: 'low' });
  assert.deepEqual(normalizeDirection({ axes: { framing: 'top', angle: 'dutch' } }).axes, { angle: 'dutch' });
  assert.deepEqual(normalizeDirection({ axes: { framing: 'medium' } }).axes, { framing: 'medium' });
});

test('the rig axes and camera bodies never ask for words in the frame', () => {
  const ids = ['camera', 'lens', 'focal', 'aperture', 'framing', 'angle', 'palette'];
  for (const axis of DIRECTOR_AXES.filter((a) => ids.includes(a.id))) {
    for (const o of axis.options) {
      assert.doesNotMatch(o.text, /\b(text|caption|title|logo|timestamp|subtitle|sign|signs|signage|vhs|camcorder)\b/i, `${axis.id}:${o.id}`);
    }
  }
});

test('era: clamps, snaps to the nearest decade, and blends the grade', () => {
  assert.equal(clampEra(1900), 1960);
  assert.equal(clampEra(2099), 2020);
  assert.equal(eraDecade(1984).label, '1980s');
  assert.equal(eraDecade(1986).label, '1990s');
  assert.deepEqual(eraGrade(1970), ERA_DECADES[1].grade);
  const mid = eraGrade(1975);
  assert.ok(mid.sat > ERA_DECADES[1].grade.sat && mid.sat < ERA_DECADES[2].grade.sat);
  assert.equal(mid.lift.length, 3);
});

test('speed ramp curves stay in range', () => {
  for (const r of SPEED_RAMPS) {
    for (let u = 0; u <= 1; u += 0.05) {
      const s = rampSpeed(r.id, u);
      assert.ok(s >= 0.199 && s <= 1.81, `${r.id} at ${u}: ${s}`);
    }
  }
  assert.equal(rampSpeed('linear', 0.5), 1);
  assert.ok(rampSpeed('bullet', 0.5) < 0.3);
  assert.equal(compileSentences(['a', ' b. ', '', null, 'c?']), 'a. b. c?');
});

// ─── Cast ───────────────────────────────────────────────────────────────────

const FAL = (n) => `https://v3.fal.media/files/x/${n}.png`;
const libraryItems = [
  { id: 'a1', kind: 'image', title: 'Mara', tags: ['cast'], notes: 'a woman in her forties, short grey hair, red wool coat.', url: '/api/media/a1.png', localUrl: '/api/media/a1.png', remoteUrl: FAL('a1') },
  { id: 'a2', kind: 'image', title: 'mara', tags: ['Cast'], url: FAL('a2'), remoteUrl: FAL('a2') },
  { id: 'b1', kind: 'image', title: 'Glow Serum', tags: ['cast', 'cast:product', 'ad'], notes: '', url: FAL('b1'), remoteUrl: FAL('b1') },
  { id: 'c1', kind: 'image', title: 'Marabou', tags: ['cast'], url: FAL('c1'), remoteUrl: FAL('c1') },
  // BytePlus output: the remote URL has expired, only the Library copy is left.
  { id: 'd1', kind: 'image', title: 'Dock', tags: ['cast', 'cast:place'], url: '/api/media/d1.png', localUrl: '/api/media/d1.png', remoteUrl: 'https://ark-content.bytepluses.com/d1.png' },
  { id: 'x1', kind: 'video', title: 'Clip', tags: ['cast'], url: FAL('x1'), remoteUrl: FAL('x1') },
  { id: 'x2', kind: 'image', title: 'Untagged', tags: ['hero'], url: FAL('x2'), remoteUrl: FAL('x2') },
  { id: 'x3', kind: 'image', title: 'Image2', tags: ['cast'], url: FAL('x3'), remoteUrl: FAL('x3') },
  { id: 'x4', kind: 'image', title: '', tags: ['cast'], url: FAL('x4'), remoteUrl: FAL('x4') },
];
const cast = castFromLibrary(libraryItems);
const byName = (n) => cast.find((m) => m.name === n);

test('cast comes from tagged, titled Library images, grouped by name', () => {
  // A cast-tagged video is a character's voice (tests/cast.test.mjs); alone it is a voice-only member.
  assert.deepEqual(cast.map((m) => [m.name, m.kind, m.refs.length]), [
    ['Mara', 'character', 2], ['Glow Serum', 'product', 1], ['Marabou', 'character', 1], ['Dock', 'place', 1], ['Clip', 'character', 0],
  ]);
  assert.equal(byName('Clip').voice.url, FAL('x1'));
  assert.equal(byName('Mara').notes, 'a woman in her forties, short grey hair, red wool coat.');
  assert.deepEqual(byName('Mara').refs.map((r) => r.url), [FAL('a1'), FAL('a2')]);
  assert.deepEqual(byName('Dock').refs, [{ itemId: 'd1', url: null, localUrl: '/api/media/d1.png', thumb: '/api/media/d1.png' }]);
});

test('cast tags and names', () => {
  assert.equal(castKindFromTags(['hero']), null);
  assert.equal(castKindFromTags(['cast']), 'character');
  assert.equal(castKindFromTags(['cast:place', 'cast']), 'place');
  assert.deepEqual(withCastTag(['hero', 'cast', 'cast:place'], 'product'), ['hero', 'cast', 'cast:product']);
  assert.deepEqual(withCastTag(['hero', 'cast'], 'character'), ['hero', 'cast']);
  assert.deepEqual(withCastTag(['hero', 'cast', 'cast:product'], null), ['hero']);
  assert.equal(castNameProblem('Mara'), null);
  assert.equal(castNameProblem('Dr Kim Lee'), null);
  assert.match(castNameProblem(''), /title/);
  assert.match(castNameProblem('Image1'), /reserved/);
  assert.match(castNameProblem('video 2'), /reserved/);
  assert.match(castNameProblem('a@b'), /@/);
  assert.match(castNameProblem('Mara.'), /start and end/);
  assert.ok(falFetchable('https://v3.fal.media/x.png'));
  assert.ok(falFetchable('https://fal.media/x.png'));
  assert.ok(!falFetchable('http://v3.fal.media/x.png'));
  assert.ok(!falFetchable('https://evilfal.media/x.png'));
  assert.ok(!falFetchable('/api/media/x.png'));
});

test('mentions: longest name, word boundary, full-width at, no emails', () => {
  const text = '@Marabou and ＠mara meet. mail me@mara.com, @Mara again, @Maraschino';
  assert.deepEqual(findMentions(text, cast).map((m) => [m.member.name, text.slice(m.start, m.end)]), [
    ['Marabou', '@Marabou'], ['Mara', '＠mara'], ['Mara', '@Mara'],
  ]);
  assert.deepEqual(mentioned(text, cast).map((m) => m.name), ['Marabou', 'Mara']);
  assert.deepEqual(findMentions('@Glow Serum on a shelf', cast).map((m) => m.member.name), ['Glow Serum']);
  assert.deepEqual(findMentions('@@Mara', cast), []);
  assert.deepEqual(findMentions('no mentions', cast), []);
});

test('mention query at the caret', () => {
  assert.deepEqual(mentionQuery('walks with @ma', 14), { at: 11, query: 'ma' });
  assert.deepEqual(mentionQuery('walks with ＠glow se', 19), { at: 11, query: 'glow se' });
  assert.equal(mentionQuery('mail me@ma', 10), null);
  assert.equal(mentionQuery('@a b c', 6), null);
  assert.equal(mentionQuery('no at sign', 10), null);
  assert.deepEqual(mentionMatches('ma', cast).map((m) => m.name), ['Mara', 'Marabou']);
  assert.deepEqual(mentionMatches('serum', cast).map((m) => m.name), ['Glow Serum']);
});

test('words only: first mention gets the notes, later ones the name', () => {
  assert.equal(plainText('@Mara holds @Glow Serum. @Mara smiles.', cast),
    'Mara (a woman in her forties, short grey hair, red wool coat) holds Glow Serum. Mara smiles.');
  const r = resolveCast('@Mara walks', cast, { slots: 0 });
  assert.equal(r.mode, 'words');
  assert.deepEqual(r.refs, []);
  assert.equal(resolveCast('nobody here', cast, { slots: 4 }).mode, 'none');
  assert.equal(resolveCast('nobody here', cast, { slots: 4 }).prompt, 'nobody here');
});

test('allocation: one picture each, characters first, then their extras', () => {
  const both = [byName('Glow Serum'), byName('Mara')];
  assert.deepEqual(allocate(both, 1).map((p) => [p.member.name, p.refs.length]), [['Mara', 1]]);
  assert.deepEqual(allocate(both, 2).map((p) => [p.member.name, p.refs.length]), [['Mara', 1], ['Glow Serum', 1]]);
  assert.deepEqual(allocate(both, 9).map((p) => [p.member.name, p.refs.length]), [['Mara', 2], ['Glow Serum', 1]]);
  assert.deepEqual(allocate(both, 0), []);
});

test('reference images: numbered after the user\'s uploads, with keep lines', () => {
  const r = resolveCast('@Glow Serum in the hand of @Mara. @Mara turns', cast, { slots: 3, offset: 1 });
  assert.equal(r.mode, 'refs');
  assert.deepEqual(r.refs.map((x) => x.itemId), ['a1', 'a2', 'b1']);
  assert.equal(r.prompt,
    'Glow Serum (the product in reference image 4) in the hand of Mara (the person in reference images 2 and 3: a woman in her forties, short grey hair, red wool coat). Mara turns.\n\n'
    + "Mara's face, hair, build and clothing 100% match the reference. Glow Serum's shape, color, label and logo 100% match the reference.");
  const h = resolveCast('@Mara waves', cast, { slots: 1, offset: 0, handles: true });
  assert.match(h.prompt, /^Mara \(the person in @Image1: a woman/);
  const two = resolveCast('@Mara waves', cast, { slots: 5, offset: 2, handles: true });
  assert.match(two.prompt, /in @Image3 and @Image4:/);
});

test('ref urls: fal URLs as-is, local copies uploaded once', async () => {
  const uploads = [];
  const upload = async (local) => { uploads.push(local); return 'https://v3.fal.media/files/re/d1.png'; };
  const cache = new Map();
  const r = resolveCast('@Dock at dawn, @Mara on it', cast, { slots: 3 });
  assert.deepEqual(await refUrls(r.refs, upload, cache), [FAL('a1'), FAL('a2'), 'https://v3.fal.media/files/re/d1.png']);
  await refUrls(r.refs, upload, cache);
  assert.deepEqual(uploads, ['/api/media/d1.png']);
  await assert.rejects(refUrls([{ itemId: 'z', url: null }], upload), /no Library copy/);
});
