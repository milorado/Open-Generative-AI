// First-aid format presets for Life Safe (B1 of the 2026-10-31 Fastlane deep
// dive): ten repeatable short-video formats that share one input form. Our own
// specs; nothing here is taken from another product's prompts or copy.
//
// Medical content: NONE is written here. What is said and what must be shown
// correctly comes from the owner/clinician through required slots that have no
// default (only a UI placeholder marked [placeholder]), so a run cannot start
// until they are filled. Protocols are Canadian (first-aid-video skill: facts
// only from the verified FACTS source, never from memory).
//
// Every preset made by firstAidFormat() carries:
//   - the shared form: topic, the protocol points that must be said (spoken
//     word for word), a duration with a word-count target, a booking CTA and a
//     caption style (both carried to the edit, never sent to the model);
//   - a format-specific "must get right" slot (what the visuals must show
//     correctly, owner-filled);
//   - firstAid: the AI label, the disclosure plan (the exact string for QC's
//     disclosure field), the clinician-review flag, autoPublish: false, and
//     the format's finishing notes.
//
// House rules carried into every template: dialogue is exactly the quoted
// lines (only spoken lines are in double quotes, so QC's SCRIPT_DRIFT reads
// them), no brand/site/CTA spoken, no lettering drawn by the model (all text
// is added in the edit), adults only, no blood or injury detail, generic
// unbranded equipment, a purposeful closing beat with the lower third clear.

export const FIRST_AID_SOURCE = 'first-aid-video';
export const AI_LABEL = 'AI-generated';
export const CLINICIAN_REVIEW_FLAG = 'needs clinician review before publish';
// Matches the Life Safe brand standard in lib/qc/brands.js (platform_toggle):
// the label is the platform's AI-content toggle, with no AI wording on screen.
export const DISCLOSURE_PLAN = 'AI-generated: platform AI-content label ON at upload (Meta, TikTok, YouTube); no AI wording on screen, in captions or in speech (Life Safe brand standard)';
export const DEFAULT_CTA = 'Book a course at lifesafe.ca';

// House word budget: 25-28 spoken words per 15 s (qc-gate's RUSHED_DELIVERY
// lever), i.e. about 1.8 words per second.
export const WORDS_PER_SECOND = 1.8;
export const wordTarget = (seconds) => Math.round(seconds * WORDS_PER_SECOND);

const T2V_MODEL = 'seedance-2.5';
const REFERENCE_MODEL = 'seedance-2.5-reference';
const DURATIONS = { t2v: [10, 15, 20, 30], reference: [10, 15] };
const SETTINGS = Object.freeze({ aspect_ratio: '9:16', resolution: '720p' });

// ── Shared form ───────────────────────────────────────────────────────────

const TOPIC_SLOT = Object.freeze({
    key: 'topic',
    label: 'Topic / skill',
    type: 'text',
    required: true,
    placeholder: '[placeholder] the one skill this video teaches',
});

const PROTOCOL_SLOT = Object.freeze({
    key: 'protocol_points',
    label: 'Protocol points that must be said (owner/clinician fills; spoken word for word)',
    type: 'textarea',
    required: true,
    placeholder: '[placeholder] The exact lines your clinician approved, from the verified Canadian protocol. Nothing from memory. Keep to the word target for the duration.',
});

const CTA_SLOT = Object.freeze({
    key: 'cta',
    label: 'Booking CTA (end card added in the edit; never spoken)',
    type: 'text',
    finishing: true,
    default: DEFAULT_CTA,
});

const CAPTION_SLOT = Object.freeze({
    key: 'captions',
    label: 'Caption style (added in the edit)',
    type: 'select',
    finishing: true,
    options: ['Word-by-word, bold, bottom third', 'Sentence captions, clean, bottom third', 'No burned-in captions'],
    default: 'Word-by-word, bold, bottom third',
});

const PRESENTER_MEDIA = Object.freeze({
    key: 'presenter',
    label: 'Presenter: a real Life Safe instructor (with written consent) or a Life Safe AI avatar',
    accept: 'image',
    required: true,
    maps: 'images_list',
    // The person on screen: a Batch cast brings their voice, not a second face (batch/cast.js).
    person: true,
});

const durationLabel = (s) => `${s} s (about ${wordTarget(s)} spoken words)`;

export function durationSlot(seconds, def = 15) {
    const options = seconds.map(durationLabel);
    return {
        key: 'duration',
        label: 'Duration (word-count target)',
        type: 'select',
        param: 'duration',
        options,
        default: durationLabel(seconds.includes(def) ? def : seconds[seconds.length - 1]),
        map: Object.fromEntries(seconds.map((s) => [durationLabel(s), s])),
    };
}

const HOUSE_RULES = `HOUSE RULES
First-aid training explainer. The spoken words are exactly the quoted lines and nothing more; no brand name, website or call to action is spoken. Adults only. No blood, wounds or injury detail. Generic unbranded equipment and clothing, no logos, and no legible text, letters or numbers anywhere in frame (all text is added in the edit). The final 1.5 seconds are a purposeful closing beat with the lower third of the frame clear for the end card.`;

// Builds one first-aid format preset in the presets.js shape.
//   spec.body          the format's own template; must use {{topic}},
//                      {{protocol_points}} (inside double quotes) and, unless
//                      mustGetRight.finishing, {{must_get_right}}
//   spec.kind          't2v' (no presenter) | 'reference' (presenter image)
//   spec.slots         the format's own style slots (optional style preset)
//   spec.mustGetRight  { label, placeholder, finishing? }
//   spec.extraSlots    more owner inputs (e.g. the selfie's real question)
//   spec.finishing     notes for the edit (end card, on-screen labels)
//   spec.remix         remix modes the format offers (see remix.js)
export function firstAidFormat(spec) {
    const kind = spec.kind;
    if (kind !== 't2v' && kind !== 'reference') throw new Error(`${spec.id}: kind must be t2v or reference`);
    const body = spec.body.trim();
    for (const key of ['topic', 'protocol_points']) {
        if (!body.includes(`{{${key}}}`)) throw new Error(`${spec.id}: body must use {{${key}}}`);
    }
    if (!body.includes('"{{protocol_points}}"')) throw new Error(`${spec.id}: the protocol points must be the quoted spoken line`);
    if (!spec.mustGetRight?.finishing && !body.includes('{{must_get_right}}')) throw new Error(`${spec.id}: body must use {{must_get_right}}`);

    const mustGetRight = {
        key: 'must_get_right',
        label: spec.mustGetRight.label,
        type: 'textarea',
        required: true,
        placeholder: spec.mustGetRight.placeholder,
        ...(spec.mustGetRight.finishing ? { finishing: true } : {}),
    };

    return {
        id: spec.id,
        name: spec.name,
        category: 'video',
        kind,
        model: kind === 'reference' ? REFERENCE_MODEL : T2V_MODEL,
        description: `${spec.description} AI-generated; needs clinician review before publish.`,
        template: `${body}\n\n${HOUSE_RULES}`,
        slots: [
            TOPIC_SLOT,
            PROTOCOL_SLOT,
            mustGetRight,
            ...(spec.extraSlots || []),
            ...(spec.slots || []),
            durationSlot(DURATIONS[kind], 15),
            CTA_SLOT,
            CAPTION_SLOT,
        ],
        media: kind === 'reference' ? [PRESENTER_MEDIA] : [],
        settings: { ...SETTINGS },
        source: FIRST_AID_SOURCE,
        remix: spec.remix || [],
        firstAid: {
            aiLabel: AI_LABEL,
            disclosure: DISCLOSURE_PLAN,
            clinicianReview: { required: true, flag: CLINICIAN_REVIEW_FLAG },
            autoPublish: false,
            protocolSlot: 'protocol_points',
            mustGetRightSlot: 'must_get_right',
            finishing: spec.finishing || [],
        },
    };
}

// ── The ten formats ───────────────────────────────────────────────────────

const PRESENTER_DELIVERY = {
    key: 'delivery',
    label: 'Delivery',
    type: 'select',
    options: [
        'calm and steady, short sentences, small natural breaths',
        'warm and upbeat, a quick smile between points',
        'direct and serious, slower on the key point',
    ],
    default: 'calm and steady, short sentences, small natural breaths',
};

const SHOWN_PLACEHOLDER = '[placeholder] What is shown must match the spoken points exactly. Write "nothing beyond the spoken lines" if nothing is shown.';
const BOTH_REMIX = ['recreate', 'format'];
const FORMAT_REMIX = ['format'];

export const firstAidPresets = [
    firstAidFormat({
        id: 'first-aid-chalkboard',
        name: 'First Aid: Chalkboard Explainer',
        kind: 't2v',
        description: 'A hand draws simple chalk pictograms that build with the narration; lettering is added in the edit.',
        body: `Vertical chalkboard explainer about {{topic}}, one continuous shot. A {{board}} fills the frame, close and square to the lens, chalk dust on the tray below. A right hand holding chalk is already drawing in the first second and keeps hold of the chalk the whole take. Simple chalk pictograms build step by step in time with the narration, chalk lines only. They show exactly this and nothing more: {{must_get_right}}. Every drawn shape stays where it was drawn. Camera: locked off, a slow physical push-in of about 10 cm over the take, 47° neutral FOV. Light: one soft warm classroom key from the upper left at 4000K, white balance fixed.

AUDIO
<Chalk scratching and tapping, quiet classroom room tone.> A warm, calm narrator voice-over says: { "{{protocol_points}}" } No music.

FINAL FRAME
The hand sets the chalk on the tray and leaves frame; the finished drawing holds with the lower third of the board clear.`,
        mustGetRight: { label: 'Must get right: what the chalk drawings show (owner fills)', placeholder: SHOWN_PLACEHOLDER },
        slots: [
            { key: 'board', label: 'Board', type: 'select', options: ['dark green slate chalkboard with white chalk', 'black slate chalkboard with soft coloured chalk'], default: 'dark green slate chalkboard with white chalk' },
        ],
        finishing: ['Step labels and key words are laid over in the edit, not drawn by the model.'],
        remix: FORMAT_REMIX,
    }),
    firstAidFormat({
        id: 'first-aid-whiteboard-presenter',
        name: 'First Aid: Whiteboard Presenter',
        kind: 'reference',
        description: 'Our instructor (or AI avatar) at a whiteboard, tapping simple diagrams while speaking to camera.',
        body: `Vertical whiteboard explainer about {{topic}}, one continuous take, handheld but steady at chest height, no cuts. @Image1 is the presenter reference: same face, build and wardrobe, a 100% match in every frame. The presenter stands beside a clean office whiteboard, half-turned to the lens and already mid-gesture in the first second, a capped dry-erase marker held in the right hand the whole take. Simple marker diagrams are already on the board as plain shapes and arrows. The board and gestures show exactly this and nothing more: {{must_get_right}}. The presenter taps the board with the capped marker on each point and speaks straight to the lens, {{delivery}}: { "{{protocol_points}}" } Light: {{light}}, white balance fixed.

AUDIO
<Quiet room tone, marker taps on the board.> No music.

FINAL FRAME
The presenter lowers the marker, nods once to the lens and steps half out of frame; the board holds with its lower third clear.`,
        mustGetRight: { label: 'Must get right: what the board diagrams and gestures show (owner fills)', placeholder: SHOWN_PLACEHOLDER },
        slots: [
            PRESENTER_DELIVERY,
            { key: 'light', label: 'Light', type: 'select', options: ['soft daylight through a side window, 5600K', 'even overhead office panels, 4000K'], default: 'soft daylight through a side window, 5600K' },
        ],
        finishing: ['Diagram labels are laid over in the edit.', 'An AI avatar presenter is disclosed by the platform AI label like any AI video.'],
        remix: BOTH_REMIX,
    }),
    firstAidFormat({
        id: 'first-aid-anatomy',
        name: 'First Aid: Skeleton / Anatomy Explainer',
        kind: 't2v',
        description: 'A schematic anatomy view highlights only the structures you list, in narration order; never gory.',
        body: `Vertical anatomy explainer about {{topic}}, one continuous shot: {{look}}, standing in a calm front three-quarter view on a dark studio background. {{camera}}. Only these structures are shown and highlighted, one at a time in narration order, nothing else added: {{must_get_right}}. The anatomy is schematic and clean, never gory: no blood, wounds or surgical detail, and no labels or lettering (labels are added in the edit).

AUDIO
<Soft low ambient hum.> A calm narrator voice-over says: { "{{protocol_points}}" } No music.

FINAL FRAME
The figure turns back to a full front view as the highlights fade; the frame holds steady with the lower third clear.`,
        mustGetRight: { label: 'Must get right: which structures are shown and highlighted (owner fills; the clinician checks the anatomy)', placeholder: '[placeholder] List only the structures this topic needs, in narration order.' },
        slots: [
            { key: 'look', label: 'Look', type: 'select', options: ['a translucent 3D anatomical figure, structures glowing soft cyan when highlighted', 'a friendly stylised cartoon skeleton, the highlighted structure glowing warm amber'], default: 'a translucent 3D anatomical figure, structures glowing soft cyan when highlighted' },
            { key: 'camera', label: 'Camera', type: 'select', options: ['A slow physical orbit of about 30 degrees around the figure', 'A slow push-in toward each highlighted structure, settling between points'], default: 'A slow physical orbit of about 30 degrees around the figure' },
        ],
        finishing: ['Structure labels are laid over in the edit and checked by the clinician.'],
        remix: FORMAT_REMIX,
    }),
    firstAidFormat({
        id: 'first-aid-talking-object',
        name: 'First Aid: Talking Object',
        kind: 't2v',
        description: 'An unbranded AED or epinephrine auto-injector comes alive and talks to a hesitating bystander, with a tone preset.',
        body: `Vertical character short about {{topic}}, one continuous shot. {{object}} sits {{setting}} and comes alive as a talking character: a simple expressive face formed from its own surface details, its shape otherwise unchanged. It is unbranded, with no logos, printed words or labels. Tone: {{tone}}. It speaks straight to the lens, to a bystander who is hesitating off-screen: { "{{protocol_points}}" } What it shows or mimes is exactly this and nothing more: {{must_get_right}}. The object keeps the same size, shape and colour in every frame. Camera: static medium close-up at object height, 47° neutral FOV, a slow physical push-in over the take. Light: soft practical light from the room, white balance fixed.

AUDIO
<Room tone of the space.> No music.

FINAL FRAME
The face settles back into the surface as the push-in completes; the object rests still and ordinary, the lower third clear.`,
        mustGetRight: { label: 'Must get right: what the object shows or mimes (owner fills)', placeholder: SHOWN_PLACEHOLDER },
        slots: [
            { key: 'object', label: 'Object', type: 'select', options: ['An automated external defibrillator (AED) in a plain unbranded case', 'An unbranded epinephrine auto-injector'], default: 'An automated external defibrillator (AED) in a plain unbranded case' },
            { key: 'setting', label: 'Setting', type: 'text', default: 'in a bright, lived-in office corridor' },
            {
                key: 'tone',
                label: 'Tone preset',
                type: 'select',
                options: [
                    'tough-love callout: blunt and impatient on the surface, caring underneath; it calls out the hesitation, never the casualty',
                    'calm coach: steady, warm and encouraging',
                    'deadpan: dry and unimpressed, quietly funny',
                ],
                default: 'tough-love callout: blunt and impatient on the surface, caring underneath; it calls out the hesitation, never the casualty',
            },
        ],
        finishing: ['Never show a brand name on the device; a branded AED or auto-injector fails QC (OTHER_BRAND_ON_SCREEN).'],
        remix: BOTH_REMIX,
    }),
    firstAidFormat({
        id: 'first-aid-news-desk',
        name: 'First Aid: News-Desk Style Explainer',
        kind: 'reference',
        description: "A playful studio-desk explainer. Clearly a styled explainer: no network branding, no 'breaking' banners, never a real news report.",
        body: `Vertical styled explainer in the look of a playful studio news desk, plainly a classroom parody rather than a real broadcast: a bright graphic set in {{palette}}, with no network or channel branding, no logos, no tickers, no banners and no lettering. @Image1 is the presenter reference: same face, build and wardrobe, a 100% match in every frame. The presenter sits behind a simple desk, both hands resting on a few blank sheets of paper, already looking up into the lens in the first second. They present today's topic, {{topic}}, {{delivery}}: { "{{protocol_points}}" } A plain screen behind them shows simple pictograms, no text, exactly this and nothing more: {{must_get_right}}. Camera: static medium shot at eye level, 47° neutral FOV, a slow physical push-in of about 10 cm. Light: even bright studio key at 5600K.

AUDIO
<Quiet studio room tone.> No music.

FINAL FRAME
The presenter squares the blank sheets on the desk with both hands and gives one small nod to the lens; the frame holds with the lower third clear.`,
        mustGetRight: { label: 'Must get right: what the background screen shows (owner fills)', placeholder: SHOWN_PLACEHOLDER },
        slots: [
            PRESENTER_DELIVERY,
            { key: 'palette', label: 'Set palette', type: 'select', options: ['warm white and soft green', 'cool grey and amber'], default: 'warm white and soft green' },
        ],
        finishing: ['The lower-third tag names it a Life Safe explainer; never a news report, a "breaking" banner or a real outlet\'s look.'],
        remix: BOTH_REMIX,
    }),
    firstAidFormat({
        id: 'first-aid-three-takes',
        name: 'First Aid: Three Takes (beginner to expert)',
        kind: 'reference',
        description: 'The same person on a training manikin in three takes, beginner, intermediate and expert, with the technique filled in by you.',
        body: `Vertical short in three takes about {{topic}}, practised on a full-body CPR training manikin lying on a floor mat in a bright first-aid classroom, never on a person. @Image1 is the performer reference: same face, build and wardrobe, a 100% match in all three takes. Three equal takes separated by hard cuts, each from the same camera position: kneeling height on the performer's shadow side, 47° neutral FOV, deep focus so the hands stay sharp. Every take is already in motion in its first frame.
TAKE 1, BEGINNER: {{beginner_take}}
TAKE 2, INTERMEDIATE: {{intermediate_take}}
TAKE 3, EXPERT: exactly this and nothing more: {{must_get_right}}
The manikin stays on the same floor marks in every take. A calm voice-over across the three takes says: { "{{protocol_points}}" } The take names are added in the edit, with no text in frame.

AUDIO
<Classroom room tone, breath, fabric on the mat.> No music.

FINAL FRAME
The expert take continues steadily to the cut, the performer's eyes lifting to the lens on the last beat; the frame stays stable.`,
        mustGetRight: { label: 'Must get right: exactly what the expert take shows (owner fills from the verified protocol)', placeholder: '[placeholder] The correct technique for this skill, as your clinician wrote it.' },
        extraSlots: [
            { key: 'beginner_take', label: 'Beginner take: what they do wrong (owner fills; the clinician approves)', type: 'textarea', required: true, placeholder: '[placeholder] The common mistakes to show, from your instructors.' },
            { key: 'intermediate_take', label: 'Intermediate take: closer, not yet right (owner fills; the clinician approves)', type: 'textarea', required: true, placeholder: '[placeholder] What is better, and what is still off.' },
        ],
        finishing: ['Take names (Beginner, Intermediate, Expert) are laid over in the edit.', 'The beginner and intermediate takes must read as wrong on screen, so no one copies them.'],
        remix: FORMAT_REMIX,
    }),
    firstAidFormat({
        id: 'first-aid-question-selfie',
        name: 'First Aid: Answer-a-Question Selfie',
        kind: 'reference',
        description: 'Our instructor answers a real student question in a phone selfie; the question is shown in the edit as a plain card.',
        body: `Phone-native vertical selfie, one continuous handheld take at eye level with natural micro-shake, no cuts. @Image1 is the instructor reference: same face, build and wardrobe, a 100% match in every frame. A first-aid instructor answers a student's question about {{topic}}. They are already mid-breath in {{setting}}, the phone in the left hand at arm's length, the right hand free. They glance down at the phone, then up to the lens, and answer as the instructor, never as a student or customer: { "{{protocol_points}}" } Anything the free hand shows is exactly this and nothing more: {{must_get_right}}. Natural, slightly imperfect window light. Room ambience only, no music, no on-screen text.

FINAL FRAME
Final 1.5 seconds: they reach toward the lens to stop the recording, ending exactly on the cut.`,
        mustGetRight: { label: 'Must get right: what the free hand shows (owner fills)', placeholder: SHOWN_PLACEHOLDER },
        extraSlots: [
            { key: 'question', label: 'The real student question, word for word (shown in the edit as a plain text card)', type: 'text', required: true, finishing: true, placeholder: '[placeholder] the question exactly as the student asked it' },
            { key: 'question_source', label: 'Where the question came from (channel and date; keep the original)', type: 'text', required: true, finishing: true, placeholder: '[placeholder] e.g. Instagram question sticker, date' },
        ],
        slots: [
            { key: 'setting', label: 'Setting', type: 'select', options: ['a training-room corner with stacked manikins softly out of focus', 'a parked car in daylight', 'a quiet home office'], default: 'a training-room corner with stacked manikins softly out of focus' },
        ],
        finishing: ['Show the question as a plain text card, not a recreated Instagram sticker or any screenshot that looks real.', 'Only real questions, with their source kept on file.'],
        remix: BOTH_REMIX,
    }),
    firstAidFormat({
        id: 'first-aid-notes-list',
        name: 'First Aid: Notes-App List',
        kind: 't2v',
        description: 'A phone in hand with a blank notes page; your list is laid over the screen in the edit, word for word, while a voice reads it.',
        body: `Vertical over-the-shoulder phone shot about {{topic}}, one continuous take, no cuts. {{hand}} holds a phone in {{setting}}. The screen shows a plain, blank, unbranded notes page with a blinking cursor, bright and evenly lit, square enough to the lens for a list to be laid over it in the edit; no legible text, app interface or logos on the screen. The thumb taps and scrolls as if typing a list, already moving in the first second. A calm voice-over reads the list: { "{{protocol_points}}" } Camera: static over the shoulder, 47° neutral FOV, focus on the screen. Light: {{light}}, white balance fixed.

AUDIO
<Soft taps on glass, room tone.> No music.

FINAL FRAME
The thumb stops and the phone tilts a little toward the lens; the screen holds steady and readable for the overlay.`,
        mustGetRight: { label: 'Must get right: the list exactly as it appears on screen (laid over in the edit, word for word)', placeholder: '[placeholder] The on-screen list, matching the spoken points.', finishing: true },
        slots: [
            { key: 'hand', label: 'Hand', type: 'select', options: ['A right hand', 'A left hand'], default: 'A right hand' },
            { key: 'setting', label: 'Setting', type: 'text', default: 'a break room, a coffee mug softly out of focus on the table' },
            { key: 'light', label: 'Light', type: 'select', options: ['soft daylight from a window at 5600K', 'warm indoor practicals at 3200K'], default: 'soft daylight from a window at 5600K' },
        ],
        finishing: ['The list is laid over the blank screen in the edit; never a screenshot of a real app or a real person\'s notes.'],
        remix: BOTH_REMIX,
    }),
    firstAidFormat({
        id: 'first-aid-stop-motion',
        name: 'First Aid: Stop-Motion Explainer',
        kind: 't2v',
        description: 'Handmade clay or paper figures act out the steps you list on a tabletop set, with a narrator.',
        body: `Vertical stop-motion explainer about {{topic}}: {{material}} on a small tabletop set, one continuous locked-off shot, animated at 12 frames per second with the slight frame-to-frame jitter of hand-animated stop motion. The figures are already moving in the first frame. They act out the steps in order, exactly this and nothing more: {{must_get_right}}. Friendly and unhurried; no injuries shown, no text or lettering on the set. Light: soft daylight from a window at the left, 5000K, white balance fixed.

AUDIO
<Soft tabletop foley: small clicks, paper rustle.> A warm narrator voice-over says: { "{{protocol_points}}" } No music.

FINAL FRAME
The figures turn to face the lens and give a small wave; the set holds with the lower third clear.`,
        mustGetRight: { label: 'Must get right: the steps the figures act out, in order (owner fills)', placeholder: '[placeholder] Each step as your clinician wrote it, in order.' },
        slots: [
            { key: 'material', label: 'Material', type: 'select', options: ['plasticine clay figures with visible thumbprints', 'cut-paper figures on a layered paper set'], default: 'plasticine clay figures with visible thumbprints' },
        ],
        finishing: ['Step numbers are laid over in the edit.'],
        remix: FORMAT_REMIX,
    }),
    firstAidFormat({
        id: 'first-aid-podcast-clip',
        name: 'First Aid: Podcast Clip',
        kind: 'reference',
        description: 'Our instructor hosting a short training-podcast clip at an unbranded mic. No guests posing as students.',
        body: `Vertical podcast clip about {{topic}}, one continuous take, no cuts. @Image1 is the host reference: same face, build and wardrobe, a 100% match in every frame. A first-aid instructor hosts a short training podcast, seated at a desk with an unbranded broadcast microphone on a boom arm and headphones on, {{room}}. Medium close-up at 29° portrait compression, static. The host is already mid-sentence in the first second, leaning toward the mic, {{delivery}}: { "{{protocol_points}}" } Any gesture or prop they show is exactly this and nothing more: {{must_get_right}}. The host is the only person in frame. Light: {{light}}.

AUDIO
<Close, dry studio room tone.> No music.

FINAL FRAME
The host leans back from the mic with a small smile and slides the headphones down to the neck; the frame holds with the lower third clear.`,
        mustGetRight: { label: 'Must get right: any gesture or prop shown (owner fills)', placeholder: SHOWN_PLACEHOLDER },
        slots: [
            PRESENTER_DELIVERY,
            { key: 'room', label: 'Room', type: 'select', options: ['acoustic foam panels and a warm practical lamp behind', 'a bookshelf softly out of focus behind'], default: 'acoustic foam panels and a warm practical lamp behind' },
            { key: 'light', label: 'Light', type: 'select', options: ['warm practical key at 3200K with a soft cool rim', 'soft daylight key at 5600K'], default: 'warm practical key at 3200K with a soft cool rim' },
        ],
        finishing: ['The host is our instructor. No guest is presented as a real student or customer.'],
        remix: BOTH_REMIX,
    }),
];

// ── Pre-publish checklist ─────────────────────────────────────────────────

const countWords = (text) => String(text || '').trim().split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

// Checks a first-aid preset's inputs before a run and lists what the edit and
// the publish step still need. Never publishes anything: autoPublish is false
// and the clinician review is always outstanding until someone records it.
// Returns { ready, problems, wordCount, wordTarget, publish }.
export function firstAidChecklist(preset, values = {}) {
    if (!preset?.firstAid) return null;
    const slots = preset.slots || [];
    const v = Object.fromEntries(slots.map((s) => [s.key, String(values[s.key] ?? s.default ?? '').trim()]));
    const problems = [];

    const missing = slots.filter((s) => s.required && !v[s.key]);
    if (missing.length) problems.push(`Fill in: ${missing.map((s) => s.label).join('; ')}`);

    const placeholders = slots.filter((s) => /\[\s*placeholder\s*\]/i.test(v[s.key] || ''));
    if (placeholders.length) problems.push(`Replace the placeholder text in: ${placeholders.map((s) => s.label).join('; ')}`);

    const durationSlotDef = slots.find((s) => s.param === 'duration');
    const seconds = durationSlotDef?.map?.[v.duration] ?? preset.settings?.duration ?? null;
    const words = countWords(v[preset.firstAid.protocolSlot]);
    const target = seconds ? wordTarget(seconds) : null;
    if (target && words > target) problems.push(`The spoken lines are ${words} words; the ${seconds} s target is about ${target}. Cut the lines or pick a longer duration.`);

    return {
        ready: problems.length === 0,
        problems,
        wordCount: words,
        wordTarget: target,
        publish: {
            aiLabel: preset.firstAid.aiLabel,
            disclosure: preset.firstAid.disclosure,
            clinicianReview: CLINICIAN_REVIEW_FLAG,
            autoPublish: false,
            cta: v.cta || '',
            captions: v.captions || '',
            onScreenList: preset.slots.find((s) => s.key === preset.firstAid.mustGetRightSlot)?.finishing ? v[preset.firstAid.mustGetRightSlot] : undefined,
            question: v.question || undefined,
            questionSource: v.question_source || undefined,
            notes: [...preset.firstAid.finishing],
        },
    };
}
