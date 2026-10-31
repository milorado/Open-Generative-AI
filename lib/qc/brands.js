// Brand rule-profiles for the QC gate, ported as data from qc-gate's
// references/brand-profiles/*.md (learnprompt.md, life-safe.md, sleep-ready.md).
// The markdown briefs stay the source of truth; keep this file in step when
// they change. `profile` is the condensed brief the vision reviewer reads.
//
// Per brand:
//   rules       which review rule codes apply (others are recorded n/a)
//   disclosure  how AI disclosure is done:
//                 'burned_in'       an on-screen label must be visible in the frames
//                 'platform_toggle' no AI wording on screen; disclosed by the upload toggle
//   feeling     the feeling every ad sells (Tier-B INFO_LED judges against it)

// Rule codes the vision/transcript review knows. `tier` A = compliance (a fail
// vetoes promote), B = creative advisory (holds), D = craft (lint).
export const REVIEW_RULES = Object.freeze({
    HAND_ARTIFACT: { tier: 'A', source: 'frames', label: 'Hand accounting (no extra/duplicate hands or fingers; props stay in a hand)' },
    GARBLED_TEXT: { tier: 'A', source: 'frames', label: 'No garbled / misspelled on-screen text or generated signage' },
    SAME_SEX_COUPLE: { tier: 'A', source: 'frames', label: 'Any implied couple/partner is cast male-female' },
    BABY_FOCUS: { tier: 'A', source: 'frames', label: 'Babies never the generated focus (no close-up AI infants, no held baby as subject)' },
    UNSAFE_SLEEP: { tier: 'A', source: 'frames', label: 'Any crib models safe sleep (bare crib, fitted sheet only; baby on back, alone)' },
    AI_LABEL_MISSING: { tier: 'A', source: 'frames', label: 'Required on-screen AI-disclosure label is visible' },
    AI_WORDING_ON_SCREEN: { tier: 'A', source: 'frames', label: 'No AI wording on screen (brand discloses via the upload toggle only)' },
    SPOKEN_PLACEHOLDER: { tier: 'A', source: 'transcript', label: 'No spoken "[PRODUCT NAME]" or unscripted brand/CTA' },
    SCRIPT_DRIFT: { tier: 'A', source: 'transcript', label: 'Delivered lines match the prompt\'s quoted dialogue' },
    BLS_UNSPELLED: { tier: 'A', source: 'transcript', label: '"B-L-S" pronounced as letters' },
    RUSHED_DELIVERY: { tier: 'A', source: 'transcript', label: 'Natural pace, at most 3.0 spoken words per second' },
    NO_DISCLOSURE_PLAN: { tier: 'A', source: 'plan', label: 'An AI-disclosure plan is recorded for the clip' },
    OTHER_BRAND_ON_SCREEN: { tier: 'A', source: 'frames', label: 'No other brand on screen (logos, wordmarks, branded products, watermarks, creator handles)' },
    SOURCE_PERSON_KEPT: { tier: 'A', source: 'frames', label: 'Remix (recreate): every person from the source video is replaced by our cast' },
    PROMPT_ADHERENCE: { tier: 'B', source: 'frames', label: 'The clip shows what the prompt asked for' },
    NO_THUMBSTOP: { tier: 'B', source: 'frames', label: 'Frame 0 stops the scroll (a finished hook composition)' },
    UNCOMMITTED_MIDDLE: { tier: 'B', source: 'frames', label: 'Commits to REAL (passes as a phone video) or SPECTACLE (proudly impossible)' },
    INFO_LED: { tier: 'B', source: 'frames', label: 'Sells the brand feeling rather than reciting facts' },
    BRAND_MISSING: { tier: 'B', source: 'frames', label: 'Finished cut: our brand / booking CTA appears' },
    CTA_LATE: { tier: 'B', source: 'frames', label: 'Finished cut: the booking CTA is on screen long enough to read before the end' },
});

// Applied to every clip, brand or not. SOURCE_PERSON_KEPT is only judged for a
// recreate remix (review.js visionRules).
const BASE_RULES = ['HAND_ARTIFACT', 'GARBLED_TEXT', 'SAME_SEX_COUPLE', 'PROMPT_ADHERENCE', 'NO_THUMBSTOP', 'UNCOMMITTED_MIDDLE', 'SPOKEN_PLACEHOLDER', 'SCRIPT_DRIFT', 'RUSHED_DELIVERY', 'OTHER_BRAND_ON_SCREEN', 'SOURCE_PERSON_KEPT'];
// Branded clips only, and only judged on a finished cut (the end card is added
// in the edit, so a raw generated clip never has it).
const FINAL_CUT_RULES = ['BRAND_MISSING', 'CTA_LATE'];

export const BRANDS = Object.freeze({
    'life-safe': {
        id: 'life-safe',
        name: 'Life Safe',
        site: 'lifesafe.ca',
        feeling: 'confidence + fun',
        disclosure: { mode: 'platform_toggle', note: "Meta's AI-disclosure toggle only; no AI wording in captions, speech or on screen." },
        rules: [...BASE_RULES, 'BLS_UNSPELLED', 'AI_WORDING_ON_SCREEN', 'INFO_LED', 'NO_DISCLOSURE_PLAN', ...FINAL_CUT_RULES],
        profile: [
            'Life Safe: first aid & CPR training classes in Canada. Campaign angle CONFIDENCE + FUN: fun lives in the classroom (laughter around a manikin); emergencies are always serious. Urgency comes from "would you know what to do?", never from graphic harm.',
            'Hard rules: no dead tail (final 1.5 s is a purposeful closing action, default: speaker reaches toward the lens to stop recording); no engine ad-libs (dialogue is exactly the quoted lines; no product name, brand name or CTA spoken); any character in medical scrubs took the BLS course and says it letter by letter ("B-L-S"); natural pace about 2.4 words/s; props held in a named hand that never releases.',
            'Prices are caption-only, never spoken. Scripts never claim the speaker is a real past student.',
            'Disclosure: Meta AI-disclosure toggle at upload only. No AI wording in captions, no spoken or on-screen disclosure.',
            'Cast: Life Safe custom avatars only (PSW, ECE, pregnant woman, new mom, new dad).',
        ].join('\n'),
    },
    'sleep-ready': {
        id: 'sleep-ready',
        name: 'Sleep Ready',
        site: 'sleepready.ca',
        feeling: 'restfulness (parents get their sleep back)',
        disclosure: { mode: 'platform_toggle', note: "Meta's AI-disclosure toggle only; no AI wording in captions or scripts." },
        rules: [...BASE_RULES, 'BABY_FOCUS', 'UNSAFE_SLEEP', 'AI_WORDING_ON_SCREEN', 'INFO_LED', 'NO_DISCLOSURE_PLAN', ...FINAL_CUT_RULES],
        profile: [
            'Sleep Ready: infant & toddler sleep coaching in Canada. Angle: parents get their sleep back; babies sleep through the night. Voice empathetic and warm; humor about parental tiredness is fine, never about a baby\'s distress or crying. The arc is relief.',
            'BABY-DEPICTION RULE (HARD): babies are never the generated focus. Parents carry every video. Babies appear only as sleep-cue b-roll (dark nursery from the doorway, monitor glow, a crib at a distance). No close-up AI infants, no infant faces, no held babies as the shot\'s subject.',
            'SAFE-SLEEP RULE (HARD): any crib or sleep space shown must be bare (fitted sheet only; no blankets, bumpers, pillows or stuffed toys); a distantly visible baby is on their back, alone in the crib.',
            'Couples are male-female (HARD). No dead tail; no engine ad-libs; natural pace; hand accounting. No outcome guarantees ("your baby WILL sleep"); benefits line is always "up to 80% MAY be covered".',
            'Disclosure: Meta AI-disclosure toggle at upload only; no AI wording in captions or scripts.',
        ].join('\n'),
    },
    learnprompt: {
        id: 'learnprompt',
        name: 'learnprompt.ca',
        site: 'learnprompt.ca',
        feeling: 'mastery ("I actually built that")',
        disclosure: { mode: 'burned_in', label: 'Created with AI', note: 'Very-real (synthetic UGC) clips carry a burned-in "Created with AI" lower-third in the title-safe area; every clip also sets the platform AI label at upload.' },
        rules: [...BASE_RULES, 'AI_LABEL_MISSING', 'INFO_LED', 'NO_DISCLOSURE_PLAN', ...FINAL_CUT_RULES],
        profile: [
            'learnprompt.ca: AI-skills education in Canada (courses, a done-for-you service, a membership). Campaign feeling MASTERY: pride, relief, confidence of being the person who now gets it. The course is named at the CTA, never recited as features.',
            'Two committed poles only: very-real (passes as a real phone testimonial) or obviously-AI spectacle (proudly impossible). The slightly-off middle fails.',
            'Hard rules: CTA is captioned, never spoken; delivered lines match the script; no dead tail; any couple is male-female; name the hand holding each prop (phone/laptop) and keep it held; continuous delivery; at most 3.0 words/s. No numeric result as a brand promise ("made $10k").',
            'Disclosure: very-real clips carry a burned-in "Created with AI" lower-third in the title-safe area (it may be added at finishing); all clips set the platform AI label at upload. Scripts never imply the speaker is a real past student.',
            'Product names and URLs are placeholders the owner has not confirmed yet.',
        ].join('\n'),
    },
});

export const BRAND_IDS = Object.freeze(Object.keys(BRANDS));

// QC input `remix`: how the clip uses a source video (presets/remix.js).
export const REMIX_VALUES = Object.freeze(['', 'recreate', 'format']);

// No brand: only the universal rules, no disclosure plan check.
export const GENERIC_BRAND = Object.freeze({
    id: '',
    name: 'No brand',
    feeling: null,
    disclosure: null,
    rules: BASE_RULES,
    profile: 'No brand profile selected: judge only the universal craft and compliance rules.',
});

export function getBrand(id) {
    if (!id) return GENERIC_BRAND;
    return BRANDS[id] || null;
}

// Public summary for the UI's brand selector.
export function brandList() {
    return BRAND_IDS.map((id) => ({ id, name: BRANDS[id].name, feeling: BRANDS[id].feeling, disclosure: BRANDS[id].disclosure.mode }));
}
