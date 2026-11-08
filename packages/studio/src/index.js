"use client";

export { default as ImageStudio } from './components/ImageStudio';
export { default as VideoStudio } from './components/VideoStudio';
export { default as ClippingStudio } from './components/ClippingStudio';
export { default as LipSyncStudio } from './components/LipSyncStudio';
export { default as RecastStudio } from './components/RecastStudio';
export { default as CinemaStudio } from './components/CinemaStudio';
export { default as AudioStudio } from './components/AudioStudio';
export { default as MarketingStudio } from './components/MarketingStudio';
export { default as AiInfluencerStudio } from './components/AiInfluencerStudio';
export { default as PresetsStudio } from './components/PresetsStudio';
export { default as StoryboardStudio } from './components/StoryboardStudio';
export { default as ThreeDStudio } from './components/ThreeDStudio';
export { default as ReshootStudio } from './components/ReshootStudio';
export { default as AssembleStudio } from './components/AssembleStudio';
export { default as CameraStageStudio } from './components/CameraStageStudio';
export { default as UgcStudio } from './components/UgcStudio';
export { default as BatchStudio } from './components/BatchStudio';
export { default as LibraryStudio } from './components/LibraryStudio';
// Vibe Motion, Workflow, Agent, Design Agent, Apps and MCP CLI studios
// depend on MuAPI-hosted services and are not exported until they run on our backend.
export * from './muapi';
export { sendToStudio, useHandoff, useHandoffNavigation } from './handoff';
