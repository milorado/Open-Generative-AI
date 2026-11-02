# Third-party notices

TomaClip is a fork of Open-Generative-AI (MIT); that notice is in `LICENSE`.
This file lists other code adapted into the studio.

## OpenField

- Source: https://github.com/wexloops/openfield, commit `96cf7c13b71456bfa28beaacc9dcca74ad829b9d`
- Used in:
  - `packages/studio/src/director/catalog.js`: the Director vocabulary (genre,
    camera, framing, light, film stock, look and grade options, genre presets,
    camera moves, era decades with their grade knobs, speed ramps and the
    ramp curve), adapted from `src/catalog.ts`.
  - `packages/studio/src/cast/mentions.js`: @mention matching
    (`findMentions`, `mentioned`, `mentionQuery`), the first-mention rewrite
    and the reference-picture allocation, adapted from `src/mentions.ts` and
    `server/cast.ts`.
  - `packages/studio/src/components/CastPromptTextarea.jsx`: the @ autocomplete
    and mention chips, after `src/Mention.tsx`.

```
MIT License

Copyright (c) 2026 David Wexler / Strangeloop Studios

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Chucksi (formerly Massless)

- Source: https://github.com/ChuckGPTX/massless, commit `1ce581bee3af2c974614bfe66a80c480c31183a1`
- Used in:
  - `packages/studio/src/director/catalog.js`: the Director's lens, focal
    length, aperture, angle and palette options, the medium close-up and
    full-body framings, and the 65mm, 35mm, Super 35 and Super 8 camera bodies,
    adapted from `public/data/rig.json`.

```
MIT License

Copyright (c) 2026 Chuck Crawley

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
