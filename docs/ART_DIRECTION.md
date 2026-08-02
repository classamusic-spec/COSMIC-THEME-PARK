# Cosmic Theme Park — Art Direction Bible (World 1: Luna Prime)

Every visual decision in the game answers to this document. If a shot on your
screen does not match what is written here, the shot is wrong.

## The pitch in one line

**A neon boardwalk carnival built on a crystal moon, with a banded gas giant
filling a third of the sky.**

Warm, hand-built, brightly-painted human fairground architecture sitting on
cold alien geology. The tension between those two is the whole look. Never let
it collapse into "generic grey sci-fi" — that is the failure mode.

## Tone

Kid-friendly and joyful, not grimdark, not horror. Think Pixar's *WALL·E*
Axiom lido deck, *Treasure Planet*'s spaceport, Tomorrowland at dusk. Rounded
corners, chunky bevels, candy paint, string lights, bunting, inflatable-looking
domes. Adults read the sophistication in the lighting and materials; kids read
the shapes and colours.

## Palette (author these as sRGB hex)

### Ground / geology — cold, desaturated, blue-violet
| Role | Hex | Notes |
| --- | --- | --- |
| Regolith base | `#3a3752` | dusty violet-grey, the default moon floor |
| Regolith highlight | `#6d6a8c` | sun-facing dust |
| Basalt | `#1f1e2c` | dark rock outcrops, near-black in shadow |
| Crystal | `#4fd6ff` | emissive cyan shelves, `emissiveIntensity` 1.6–2.4 |
| Crystal deep | `#1a5f88` | crystal in shadow |
| Ice / volatiles | `#cfe9ff` | high roughness-variance frost |
| Methane pool | `#0d4f5c` | dark teal, high specular, animated normals |

### Park architecture — warm, saturated, human
| Role | Hex | Notes |
| --- | --- | --- |
| Signal orange | `#ff7a29` | primary accent — canopies, stripes, queue rails |
| Rocket red | `#ff3b57` | secondary accent, ride cars |
| Custard | `#ffd166` | tent stripes, bulb lights |
| Mint | `#4ff0c1` | shop trim, holo panels |
| Magenta | `#ff4fd8` | neon signage |
| Deck plate | `#e8e6f2` | painted white metal, the main structural colour |
| Deck shadow | `#a9a5bd` | AO'd underside of the same |

### Sky
| Role | Hex |
| --- | --- |
| Zenith | `#05060f` |
| Horizon (night) | `#141033` |
| Horizon (day) | `#3b2d63` |
| Nebula A | `#7b2ff7` |
| Nebula B | `#00d4ff` |
| Nebula C (rare, warm) | `#ff5f6d` |
| Sun disc | `#fff4e0` |
| Gas giant bands | `#e8a15c` / `#b06840` / `#f2d6b3` |

**Colour discipline:** cold ground, warm park, one saturated neon accent per
building. Never more than three saturated hues in one structure.

## Lighting

* **Key** — one directional "sun", colour `#fff1dc` at day, intensity 3.2.
  It is the only shadow caster. Shadow bias tuned so guests keep contact
  shadows at 1.5 m scale.
* **Bounce/ambient** — a generated environment map (PMREM from the sky), not a
  flat `AmbientLight`. Ambient must be violet-tinted from below (`#2a2340`) so
  shadowed sides read cold against warm key.
* **Practicals** — every ride, shop and lamp post carries emissive geometry.
  At night these plus bloom are what make the park sing. Cheap point lights are
  allowed only for the ~8 most important; everything else fakes it with
  emissive + light-cone billboards.
* **Airless-moon rule:** there is no atmospheric haze at distance in daylight,
  so distance falloff comes from a subtle violet fog only below the horizon
  line, plus dust-storm weather. Shadows are *hard-edged and very dark* — this
  is the single strongest "we are on a moon" cue. Do not wash it out.

## Time of day

The day/night cycle is the game's mood engine.

| Phase | dayFraction | Look |
| --- | --- | --- |
| Deep night | 0.00–0.18 | Nebula at full strength, park is pure neon, gas giant is a thin lit crescent |
| Dawn | 0.18–0.30 | Long violet shadows, sun grazing crystal shelves |
| Day | 0.30–0.68 | High contrast, hard black shadows, sky still starry (airless) |
| Golden | 0.68–0.85 | The hero look. Low amber key, long shadows, neon starting to win |
| Dusk | 0.85–1.00 | Gas giant terminator sweeps the ground, aurora ribbons |

**Golden hour (0.72) is the marketing shot.** It must be the most beautiful
frame in the game.

## Sky composition

1. **Star field** — 6–8k stars, varied temperature-tinted colour, subtle
   twinkle, correct magnitude distribution (few bright, many dim).
2. **Nebula** — volumetric-looking fBm clouds in the skybox shader; purple and
   cyan lobes with a warm core. Must be *soft* — no visible noise octaves,
   no tiling seams. Parallax-free (infinite distance).
3. **Gas giant** — occupies ~28° of the sky, low on one horizon. Banded,
   subtly rotating, with a terminator lit from the same direction as the sun,
   a thin bright ring system seen near-edge-on, and two small moons.
4. **Aurora** — during `aurora` weather, animated ribbon curtains keyed cyan
   to magenta near the horizon.

## Scale (this is where sims usually fail — be strict)

* Tile = **4 m**. Guest height = **1.7 m** (children 1.2 m).
* A path is 1 tile wide; a two-lane midway is 2 tiles.
* Shop stalls: 2×2 tiles, ~5 m tall including signage.
* Flat rides: 3×3 to 5×5 tiles, 8–14 m tall.
* Coaster lift hills: 22–40 m. The headline coaster must be visible from
  anywhere in the park — it is the skyline.
* **Everything must read against a 1.7 m guest.** Put a guest next to it in
  your test shot. Handrails at 1.0 m, steps at 0.18 m, doorways at 2.1 m.

## Material rules

* Painted metal: roughness 0.35–0.5, metalness 0.0, with a subtle clearcoat on
  hero ride cars only.
* Bare structural metal: roughness 0.25, metalness 0.9, tinted `#c8ccd8`.
* **Every surface needs breakup.** Nothing is a flat colour: dust accumulation
  in crevices, edge wear on high-traffic corners, a faint grime gradient rising
  from the ground. Procedural noise into roughness/AO is the cheapest win and
  the difference between "prototype" and "AAA".
* Emissive signage gets a slight bloom halo and a matching light pool on the
  ground below it (decal or projected texture).

## Silhouette & composition

* Vertical variety is mandatory: the skyline must have at least three distinct
  height tiers (stalls ~5 m, flat rides ~12 m, coaster/tower ~35 m).
* Repeated props must vary — rotation, scale ±8 %, and colour index — or the
  park reads as copy-paste.
* Flags, banners, bunting and spinning elements give the park *motion* even
  when the camera is still. Never let a frame be completely static.

## VFX that must exist

* Ride motion trails and steam/vapour jets (vacuum-appropriate: fast-dissipating
  crystalline vapour, not billowing smoke).
* Dust kicked up along paths where guests walk.
* Fireworks / light shows at night on a timer.
* Meteor showers during `meteor` weather, with ground flash.
* Guest thought bubbles that are cute, legible and never occlude gameplay.
* Sparkles on crystal formations catching the sun.

## UI

Sci-fi HUD but **warm and friendly**, not cold military. Rounded rectangles,
soft glass blur, cyan/orange accents on near-black `#0b0d1a` at 85 % opacity.
Large hit targets (44 px min). Icons must be legible at a glance by a
seven-year-old. Numbers are monospace and never jitter in width.

## The bar

Screenshots are judged against Planet Coaster and RollerCoaster Tycoon 3 in a
blind side-by-side. "Looks like a decent Three.js demo" is a **fail**. The
questions that decide it:

1. Does it look *built* — with structure, joints, supports, and wear — or does
   it look like primitives glued together?
2. Is there detail at three distances: silhouette, mid-range form, close-up
   texture?
3. Is the lighting doing dramatic work, or is everything evenly lit?
4. Does the frame have a focal point and depth, or is it a flat field of stuff?
5. Would a stranger scrolling past stop on this image?
