// Rig, animation and export options for the 3D Studio, shared by the studio UI
// and the gateway's Tripo mapping (lib/tripo/models.js). From Tripo's V3 docs
// (developers.tripo3d.ai, read 2026-10-24) for rigs made with RIG_MODEL.

export const RIG_MODEL = 'v3.0-20260909';
export const RIG_TYPES = ['biped', 'quadruped', 'hexapod', 'octopod', 'avian', 'serpentine', 'aquatic', 'others'];
// Bone naming for biped rigs. Mixamo is the most portable (Unity retargets it).
export const RIG_SPECS = ['mixamo', 'unity', 'unreal', 'vrm', 'actorcore', 'tripo'];
export const DEFAULT_RIG_SPEC = 'mixamo';
export const RIG_SPEC_LABELS = { mixamo: 'Mixamo', unity: 'Unity Humanoid', unreal: 'Unreal Mannequin', vrm: 'VRM 1.0', actorcore: 'ActorCore', tripo: 'Tripo native' };
export const EXPORT_FORMATS = ['FBX', 'GLTF', 'USDZ', 'OBJ', 'STL', '3MF'];
export const EXPORT_FORMAT_HINTS = { FBX: 'Unity, Unreal, Blender', GLTF: 'web, three.js', USDZ: 'Apple AR', OBJ: 'no animation', STL: '3D printing', '3MF': '3D printing' };
// Retarget takes up to 5 presets per task.
export const MAX_ANIMATIONS = 5;
export const ANIMATION_PRESETS = {
    biped: ['idle', 'walk', 'run', 'jump', 'turn', 'climb', 'dive', 'slash', 'shoot', 'hurt', 'fall'].map((n) => `preset:${n}`),
    quadruped: ['preset:quadruped:walk'],
    hexapod: ['preset:hexapod:walk'],
    octopod: ['preset:octopod:walk'],
    serpentine: ['preset:serpentine:march'],
    aquatic: ['preset:aquatic:march'],
};
export const presetLabel = (preset) => String(preset).split(':').pop().replace(/_/g, ' ');
// Files the in-browser viewer can show; the rest are download-only.
export const isViewableModel = (url) => /\.(glb|gltf)(\?|#|$)/i.test(String(url || ''));
