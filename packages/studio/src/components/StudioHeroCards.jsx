"use client";

import LocalThumb from "./LocalThumb.jsx";

// The four overlapping cards above "START CREATING WITH ..." on each studio's
// empty state. Images come from public/hero/ (see localMedia.manifest.json,
// set "hero"); until they are generated the cards show gradient placeholders.

const CARD_BASE =
  "border border-white/10 shadow-2xl transform hover:rotate-0 hover:scale-110 hover:z-20 transition-all duration-300 overflow-hidden bg-white/[0.01] flex-shrink-0";

const CARDS = [
  { id: "hero-1", className: "w-18 h-22 sm:w-24 sm:h-28 rounded-2xl -rotate-[12deg]" },
  { id: "hero-2", className: "w-18 h-22 sm:w-24 sm:h-28 rounded-2xl -rotate-[4deg] -ml-3 sm:-ml-4" },
  { id: "hero-3", className: "w-18 h-18 sm:w-24 sm:h-24 rounded-full rotate-[6deg] -ml-3 sm:-ml-4" },
  { id: "hero-4", className: "w-18 h-22 sm:w-24 sm:h-28 rounded-2xl rotate-[12deg] -ml-3 sm:-ml-4" },
];

export default function StudioHeroCards() {
  return (
    <div className="flex items-center justify-center gap-1.5 md:gap-3 mb-10 select-none scale-90 sm:scale-100">
      {CARDS.map((card, idx) => (
        <div key={card.id} className={`${card.className} ${CARD_BASE}`}>
          <LocalThumb set="hero" id={card.id} alt={`Creative asset ${idx + 1}`} showLabel={false} loading="eager" />
        </div>
      ))}
    </div>
  );
}
