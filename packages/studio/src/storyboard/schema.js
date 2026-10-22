// Storyboard format shared by the panel planner (/api/storyboard, Claude) and
// the Storyboard studio (drawing, rendering, animating panels).
//
// Storyboard: {
//   title:        string
//   aspect_ratio: '16:9' | '9:16' | '1:1' | '4:3' | '3:4'
//   characters:   [{ name, description }]          descriptions keep drawings consistent
//   panels:       [Panel]                           in reading order
// }
// Panel: {
//   id:          'P1', 'P2', …                     unique
//   node_id:     branch-map node id ('N2', 'N2-wrong-A') or null for plain plots
//   scene:       short scene heading
//   shot:        one of SHOTS
//   angle:       one of ANGLES
//   move:        one of MOVES (for the animated version)
//   lens:        one of LENSES — horizontal FOV in degrees (84 wide … 29 tele)
//   characters:  [{ name, pose, expression }]      physical, drawable pose; names from the cast
//   setting:     where, with light sources that exist in the scene
//   action:      what visibly happens in this beat (present tense, physical)
//   dialogue:    [{ speaker, line }]               may be empty
//   sfx:         string | ''                       onomatopoeia / sound note
//   duration_sec: number                           target length when animated (4–15)
// }

export const SHOTS = ['extreme wide', 'wide', 'full', 'medium', 'medium close-up', 'close-up', 'extreme close-up', 'over-the-shoulder', 'insert'];
export const ANGLES = ['eye level', 'high angle', 'low angle', 'overhead', 'worm\'s-eye', 'dutch'];
export const MOVES = ['static', 'push-in', 'pull-out', 'pan', 'tilt', 'dolly', 'tracking', 'orbit', 'handheld'];
export const LENSES = [84, 63, 47, 29];
export const ASPECTS = ['16:9', '9:16', '1:1', '4:3', '3:4'];

const str = { type: 'string' };

// JSON schema for Claude's structured output (a Storyboard).
export const STORYBOARD_JSON_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    required: ['title', 'aspect_ratio', 'characters', 'panels'],
    properties: {
        title: str,
        aspect_ratio: { type: 'string', enum: ASPECTS },
        characters: {
            type: 'array',
            items: {
                type: 'object', additionalProperties: false, required: ['name', 'description'],
                properties: { name: str, description: str },
            },
        },
        panels: {
            type: 'array',
            items: {
                type: 'object',
                additionalProperties: false,
                required: ['id', 'node_id', 'scene', 'shot', 'angle', 'move', 'lens', 'characters', 'setting', 'action', 'dialogue', 'sfx', 'duration_sec'],
                properties: {
                    id: str,
                    // anyOf rather than a type array: structured outputs documents anyOf + null.
                    node_id: { anyOf: [{ type: 'string' }, { type: 'null' }] },
                    scene: str,
                    shot: { type: 'string', enum: SHOTS },
                    angle: { type: 'string', enum: ANGLES },
                    move: { type: 'string', enum: MOVES },
                    lens: { type: 'integer', enum: LENSES },
                    characters: {
                        type: 'array',
                        items: {
                            type: 'object', additionalProperties: false, required: ['name', 'pose', 'expression'],
                            properties: { name: str, pose: str, expression: str },
                        },
                    },
                    setting: str,
                    action: str,
                    dialogue: {
                        type: 'array',
                        items: {
                            type: 'object', additionalProperties: false, required: ['speaker', 'line'],
                            properties: { speaker: str, line: str },
                        },
                    },
                    sfx: str,
                    duration_sec: { type: 'integer' },
                },
            },
        },
    },
};

// Returns a list of problems (empty when valid). castNames limits who may appear.
export function validateStoryboard(sb, { castNames } = {}) {
    const errors = [];
    if (!sb || typeof sb !== 'object') return ['not an object'];
    if (!ASPECTS.includes(sb.aspect_ratio)) errors.push(`aspect_ratio ${sb.aspect_ratio} not allowed`);
    if (!Array.isArray(sb.panels) || sb.panels.length === 0) errors.push('no panels');
    const names = new Set(castNames || (sb.characters || []).map((c) => c.name));
    const ids = new Set();
    for (const p of sb.panels || []) {
        const where = `panel ${p.id}`;
        if (!p.id || ids.has(p.id)) errors.push(`${where}: missing or duplicate id`);
        ids.add(p.id);
        if (!SHOTS.includes(p.shot)) errors.push(`${where}: shot ${p.shot}`);
        if (!ANGLES.includes(p.angle)) errors.push(`${where}: angle ${p.angle}`);
        if (!MOVES.includes(p.move)) errors.push(`${where}: move ${p.move}`);
        if (!LENSES.includes(p.lens)) errors.push(`${where}: lens ${p.lens}`);
        if (!p.action) errors.push(`${where}: no action`);
        for (const c of p.characters || []) {
            if (!names.has(c.name)) errors.push(`${where}: ${c.name} is not in the cast`);
        }
        if (!(p.duration_sec >= 4 && p.duration_sec <= 15)) errors.push(`${where}: duration_sec ${p.duration_sec} outside 4–15`);
    }
    return errors;
}

// A scenario-writer branch map (see ~/.claude/skills/scenario-writer/references/branch-map-spec.md).
export function isBranchMap(value) {
    return Boolean(value && typeof value === 'object' && Array.isArray(value.nodes) && value.nodes.every((n) => n && n.id && n.type));
}

// Nodes that get footage: everything except text-only consequences.
export function filmableNodes(map) {
    return map.nodes.filter((n) => !(n.type === 'consequence' && !n.video));
}

const LENS_WORDS = { 84: 'wide-angle', 63: 'moderately wide', 47: 'normal', 29: 'telephoto' };

export const SKETCH_STYLE = 'Black-and-white storyboard sketch: clean confident ink line art on plain white, no color, no shading or gradients, light gray construction lines allowed, simple readable shapes, characters on-model with the reference sheets, no text, no speech balloons, no panel borders.';

// Prompt for drawing a panel as a line-art storyboard frame.
export function sketchPrompt(panel, storyboard = {}) {
    const cast = new Map((storyboard.characters || []).map((c) => [c.name, c.description]));
    const people = (panel.characters || []).map((c) => {
        const look = cast.get(c.name);
        const body = [c.pose, c.expression].map((s) => (s || '').trim()).filter(Boolean).join(', ');
        return `${c.name}${look ? ` (${look})` : ''}${body ? `: ${body}` : ''}`;
    });
    return [
        `${capitalize(panel.shot)} shot, ${panel.angle}, ${LENS_WORDS[panel.lens] || ''} ${panel.lens}° field of view.`,
        `Setting: ${panel.setting}.`,
        people.length ? `In frame — ${people.join('; ')}.` : 'No people in frame.',
        `Action: ${panel.action}.`,
        SKETCH_STYLE,
    ].join(' ').replace(/\s+/g, ' ').replace(/\.\./g, '.').trim();
}

// Prompt for turning a sketch into a finished key frame (photoreal, on-model).
export function renderPrompt(panel) {
    return `Turn the first image, a storyboard sketch, into a finished photoreal film frame with exactly the same composition, camera angle, framing and poses. The people match their character reference images (same face, build, hair and wardrobe). Setting: ${panel.setting}. Natural light from sources that exist in the scene, real textures, no text, no drawing lines left.`.replace(/\s+/g, ' ');
}

// Prompt for animating a panel from its first frame.
export function animatePrompt(panel) {
    const lines = (panel.dialogue || []).map((d) => `${d.speaker} says exactly: "${d.line}"`);
    return [
        `${capitalize(panel.move)} camera, ${panel.shot} shot, ${panel.angle}.`,
        `Starting exactly from the first frame: ${panel.action}.`,
        lines.length ? `${lines.join(' ')} — no other words are spoken.` : '',
        panel.sfx ? `Sound: ${panel.sfx}.` : '',
        'One continuous take, motion from the first frame, ending on a clear final pose.',
    ].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
}

function capitalize(s = '') {
    return s.charAt(0).toUpperCase() + s.slice(1);
}
