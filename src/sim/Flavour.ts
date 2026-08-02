/**
 * Guest-facing flavour text: names, thoughts and reactions.
 *
 * Voice guide — this is what gives the park its personality:
 *  - Warm, funny, never mean. A seven-year-old should laugh; an adult should
 *    smirk at the dryness.
 *  - Thoughts are short (fits a bubble, ~40 chars) and always readable aloud.
 *  - Complaints are wry, never distressing. Nobody is ever in danger.
 */
import type { Rng } from '@/core/rng';
import type { AgeBand, Guest } from '@/core/types';

const FIRST_NAMES = [
  'Ada', 'Bo', 'Cass', 'Dex', 'Elu', 'Fen', 'Gus', 'Hana', 'Ivo', 'Juno',
  'Kip', 'Lux', 'Mira', 'Nox', 'Orin', 'Pim', 'Quill', 'Rhea', 'Sol', 'Tao',
  'Uma', 'Vex', 'Wren', 'Xan', 'Yara', 'Zeph', 'Bramble', 'Clove', 'Dune',
  'Ember', 'Flint', 'Grove', 'Halo', 'Iris', 'Jet', 'Koda', 'Lark', 'Moss',
  'Nell', 'Onyx', 'Pike', 'Rook', 'Sage', 'Tilda', 'Vale', 'Wisp',
];

const LAST_NAMES = [
  'Ashgrove', 'Bellweather', 'Cinderly', 'Dustmoor', 'Everlight', 'Farhaven',
  'Glassbrook', 'Halloway', 'Ironvale', 'Juniper', 'Kestrel', 'Lumen',
  'Marrowfield', 'Nightingale', 'Oakhelm', 'Pallas', 'Quicksilver', 'Ravenna',
  'Starling', 'Thistlewood', 'Umberly', 'Vantage', 'Winterbourne', 'Yarrow',
];

export function guestName(rng: Rng): string {
  return `${rng.pick(FIRST_NAMES)} ${rng.pick(LAST_NAMES)}`;
}

export function staffName(rng: Rng): string {
  return `${rng.pick(FIRST_NAMES)} ${rng.pick(LAST_NAMES)}`;
}

// ---------------------------------------------------------------------------
// Thoughts, keyed by what triggered them
// ---------------------------------------------------------------------------

export type ThoughtKey =
  | 'arrive'
  | 'happy'
  | 'wow'
  | 'hungry'
  | 'thirsty'
  | 'bathroom'
  | 'tired'
  | 'nauseous'
  | 'lost'
  | 'expensive'
  | 'bargain'
  | 'litter'
  | 'queueLong'
  | 'rideGreat'
  | 'rideBoring'
  | 'rideScary'
  | 'broken'
  | 'leaving'
  | 'scenery'
  | 'view';

const THOUGHTS: Record<ThoughtKey, string[]> = {
  arrive: [
    'Whoa. Look at the sky!',
    'I have been saving up for this.',
    'Which one first? All of them.',
    'Gravity feels funny. I love it.',
  ],
  happy: [
    'Best day off this cycle.',
    'I am having a genuinely nice time.',
    'This place is wonderful.',
    'I never want to go home.',
  ],
  wow: [
    'That is enormous!',
    'How does that even stay up?',
    'I have to ride that.',
    'Somebody built this. Amazing.',
  ],
  hungry: [
    'I could eat an entire moon.',
    'Is that noodles I smell?',
    'Getting hungry...',
    'My stomach is making planet noises.',
  ],
  thirsty: [
    'So thirsty.',
    'I would pay real money for a fizz.',
    'Need a drink.',
    'Recycled air is very drying.',
  ],
  bathroom: [
    'I need a recycler. Soon.',
    'Where are the restrooms?',
    'This is becoming urgent.',
    'Should not have had the second fizz.',
  ],
  tired: [
    'My legs have filed a complaint.',
    'Just need to sit down a minute.',
    'Low gravity, high step count.',
    'Is there a bench anywhere?',
  ],
  nauseous: [
    'Ooh. That was a lot.',
    'I need to stand still for a bit.',
    'Not doing that one again. Today.',
    'Everything is spinning slightly.',
  ],
  lost: [
    'How do I get out of here?',
    'This path goes nowhere!',
    'I think I am going in circles.',
    'Someone please build a walkway.',
  ],
  expensive: [
    'That is daylight robbery.',
    'How much?!',
    'I am not paying that.',
    'Cheaper on the orbital, honestly.',
  ],
  bargain: [
    'That is a fair price!',
    'What a bargain.',
    'I will have two, then.',
    'Good value, this place.',
  ],
  litter: [
    'Someone should sweep up.',
    'Careful where you step.',
    'This midway is a state.',
    'A bin would not go amiss.',
  ],
  queueLong: [
    'This queue is enormous.',
    'I have been here a while now.',
    'Is it worth the wait? ...Probably.',
    'The line has its own weather.',
  ],
  rideGreat: [
    'That was FANTASTIC!',
    'Again! Again!',
    'Worth every credit.',
    'My hair is still up there somewhere.',
  ],
  rideBoring: [
    'That was... fine.',
    'I expected more, honestly.',
    'Well. That happened.',
    'A bit tame for my tastes.',
  ],
  rideScary: [
    'I screamed the whole way.',
    'Never again. Probably.',
    'My stomach is still in orbit.',
    'That was TOO much!',
  ],
  broken: [
    'It broke down. Typical.',
    'Where is the mechanic?',
    'It has been closed for ages.',
    'Out of order. Again.',
  ],
  leaving: [
    'Time to head home.',
    'What a day. What a place.',
    'I will be back next cycle.',
    'Goodbye, Luna Prime.',
  ],
  scenery: [
    'This corner is lovely.',
    'Someone has real taste.',
    'Look at those crystals!',
    'I want a garden like this.',
  ],
  view: [
    'You can see the rings from here.',
    'That planet never gets old.',
    'What a view.',
    'I could watch this all night.',
  ],
};

export function thought(rng: Rng, key: ThoughtKey): string {
  return rng.pick(THOUGHTS[key]);
}

// ---------------------------------------------------------------------------
// Guest archetypes — drives look, wallet and thrill appetite at spawn
// ---------------------------------------------------------------------------

export interface Archetype {
  ageBand: AgeBand;
  weight: number;
  cash: [number, number];
  thrill: [number, number];
  generosity: [number, number];
  speed: [number, number];
  scale: [number, number];
}

export const ARCHETYPES: readonly Archetype[] = [
  { ageBand: 'child',  weight: 0.26, cash: [25, 70],   thrill: [0.05, 0.4], generosity: [0.5, 0.95], speed: [1.5, 2.1], scale: [0.68, 0.78] },
  { ageBand: 'teen',   weight: 0.24, cash: [45, 130],  thrill: [0.6, 1.0],  generosity: [0.4, 0.8],  speed: [1.7, 2.3], scale: [0.9, 0.99] },
  { ageBand: 'adult',  weight: 0.38, cash: [90, 320],  thrill: [0.3, 0.85], generosity: [0.35, 0.8], speed: [1.3, 1.8], scale: [0.98, 1.06] },
  { ageBand: 'senior', weight: 0.12, cash: [70, 260],  thrill: [0.05, 0.35],generosity: [0.3, 0.7],  speed: [0.9, 1.25],scale: [0.93, 1.0] },
];

export function pickArchetype(rng: Rng): Archetype {
  const total = ARCHETYPES.reduce((a, b) => a + b.weight, 0);
  let r = rng.next() * total;
  for (const a of ARCHETYPES) {
    r -= a.weight;
    if (r <= 0) return a;
  }
  return ARCHETYPES[ARCHETYPES.length - 1];
}

/** Suit colours guests wear — bright, distinguishable, readable at distance. */
export const GUEST_SUIT_COLORS = [
  0xff7a29, 0xff3b57, 0xffd166, 0x4ff0c1, 0x4fd6ff, 0xff4fd8,
  0x8affc1, 0xffa8d8, 0x9d7bd8, 0xe8e6f2, 0x6ea8ff, 0xffc98a,
];

/** Visor tints — cooler than the suits so faces stay readable. */
export const GUEST_VISOR_COLORS = [
  0x2a3355, 0x1d4a5c, 0x3a2a55, 0x14202e, 0x442a3a, 0x22384a,
];

/** Staff uniform colours, one per role. */
export const STAFF_COLORS: Record<string, number> = {
  janitor: 0x4ff0c1,
  mechanic: 0xff7a29,
  entertainer: 0xff4fd8,
  security: 0x4fd6ff,
};

/** Human label for a guest's dominant unmet need, used in the inspector panel. */
export function dominantNeed(g: Guest): string {
  const n = g.needs;
  const pairs: [string, number][] = [
    ['Hungry', 1 - n.hunger],
    ['Thirsty', 1 - n.thirst],
    ['Needs a restroom', 1 - n.bathroom],
    ['Tired', 1 - n.energy],
    ['Feeling queasy', n.nausea],
  ];
  pairs.sort((a, b) => b[1] - a[1]);
  return pairs[0][1] > 0.45 ? pairs[0][0] : 'Content';
}
