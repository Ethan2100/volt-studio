# Getting Volt3D closer to the Genshin Impact look

A grounded answer to "what would it take to recreate Genshin's graphics,"
written against what `plugins/combat3d/engine3d.volt` already has. Sources
for the technique breakdown are listed at the bottom.

## What Genshin's look actually is

It's not one trick, it's a stack of them:

1. **Character models are the foundation.** Hand-sculpted, properly rigged
   and skinned humanoid meshes (real joints, blend shapes for facial
   expression), with hand-painted diffuse textures that already have soft
   shading gradients baked in by an artist - the shader adds crispness on
   top of art that was already doing most of the work.
2. **2-3 tone toon shading**, usually from a gradient ramp texture rather
   than a hard `step()`, so the lit/shadow split isn't razor sharp.
3. **A baked "face shadow map."** Faces are smooth and low-poly, so normal-
   based lighting looks wrong on them (patchy, flickers as the character
   turns). Genshin-style shaders instead sample a small texture that
   encodes, per-angle, where the shadow line on the face should sit
   relative to the light direction - a lookup, not a lighting calculation.
4. **Inverted-hull outlines**, usually tinted a darkened version of each
   material's own color rather than flat black, with configurable
   per-material thickness.
5. **A sharp rim light / fresnel term**, often driven by a second small
   mask texture per material so hair, cloth, metal and skin each get a
   different rim intensity and a different specular "shine" shape.
6. **Soft, often color-tinted shadows** rather than pure black.
7. **Painterly environment art and post-processing**: hand-painted terrain
   and foliage textures, bloom, a color-grade LUT, light shafts, a dynamic
   sky.

## What `combat3d` already has

Checked directly in `plugins/combat3d/engine3d.volt`:

- `G3.toon()` - a `MeshToonMaterial` with a 3-band gradient map. That's (2)
  above, already working.
- `outlineMat()` / inverted-hull outline meshes on every rigged part -
  that's half of (4). Currently a single outline color, not yet tinted
  per-material.
- `UnrealBloomPass` with a quality-tier toggle (Low/Medium/High) - a slice
  of (7).
- Procedural humanoid rigs built from boxes/cylinders/cones, not skinned
  mesh characters - this is the gap that matters most, see below.

Not present yet: face shadow maps (3), rim light (5), tinted shadows (6),
color grading or painterly environment art (7).

## The real blocker: character fidelity, not shaders

Every technique above except (1) can be added to an existing mesh with
shader work. (1) can't - no shader makes a box-and-cylinder procedural rig
read as a Genshin character, because the silhouette, proportions and
texture work are themselves most of what sells the look. This is an art
pipeline problem before it's an engine problem.

The practical way around it for a solo effort: **VRoid Studio** (free) lets
anyone build and rig an anime-style humanoid character - face sliders,
hair cards, clothing - and export it as VRM, which is glTF underneath.
World Studio's existing `.glb` import path (`model3d`, built this session)
can take that directly once the VRM wrapper is stripped or converted with
a free tool, and there are already CC0 VRoid model packs floating around
(OpenGameArt) if building characters by hand isn't the goal. This is the
single highest-leverage next step: it turns "sculpt and rig anime
characters from scratch" into "download or build a rigged anime character
and skin it with our toon shader."

## A realistic staged plan

Ordered by (visual payoff) / (effort), not by how Genshin's own pipeline
was built:

1. **Per-material outline tinting.** `outlineMat()` currently takes one
   outline color; make it a darkened shade of the material's own base
   color by default. Small change, existing code, immediate improvement.
2. **Rim light.** Add a fresnel term via `onBeforeCompile` on the existing
   `MeshToonMaterial` (Three.js supports patching built-in materials this
   way without writing a full custom shader from scratch). One new
   per-material "rim intensity" value, reusing material colors already in
   `PAL`/`LOOKS`.
3. **Color grading pass.** A `ShaderPass` LUT or a simple tone-curve pass
   added to the existing bloom composer. Pure post-processing, no asset
   work, changes the whole game's mood in one step.
4. **Tinted/soft shadows.** Needs a small shader patch too (stock
   `MeshToonMaterial` doesn't expose a shadow-color uniform), but it's in
   the same `onBeforeCompile` family as (2).
5. **Real rigged character models** (the VRoid path above). Bigger,
   one-time investment per character, but it's what everything else is
   waiting on - (3) the face shadow map only makes sense once there's a
   real face to apply it to.
6. **Face shadow maps**, once (5) exists: a small per-character texture
   plus a lookup in the face material's shader, replacing normal-based
   toon shading on the head only.
7. **Painterly environment art.** Separate and large - World Studio's
   blocky primitive-based world building is nothing like hand-painted
   open-world terrain. Partial wins are reachable (soft gradient skies,
   light shafts, foliage billboards); full open-world art direction at
   Genshin's scale is realistically out of reach for a solo project and
   is its own multi-month-plus effort even with a team.

## Bottom line

Steps 1-4 are achievable in the engine as it stands, in days not months,
and would visibly close the gap on anything using the existing procedural
rigs. Step 5 is the one real bottleneck, and it's solvable with existing
free tools (VRoid Studio + the .glb import path) rather than needing new
engine work - it just takes time per character. Step 7 (full painterly
open-world art) is the one piece of "the Genshin look" that's genuinely
out of scope for a solo project at full fidelity.

## Sources

- [Breakdown: Setting up a Genshin Impact-style shader in Unreal Engine 5](https://80.lv/articles/breakdown-setting-up-a-genshin-impact-style-shader-in-unreal-engine-5)
- [NoiRC256/URPSimpleGenshinShaders](https://github.com/NoiRC256/URPSimpleGenshinShaders) - the face-shadow-map technique description
- [VRoid Studio CC0 models on OpenGameArt](https://opengameart.org/content/vroid-studio-cc0-models)
- [Easy Anime Character Creation with VRoid Studio and Blender](https://gamefromscratch.com/easy-anime-character-creation-with-vroid-studio-and-blender/)
