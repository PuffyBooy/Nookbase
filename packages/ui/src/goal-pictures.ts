/**
 * Built-in pictures of GoalFill (M43, mirrors GOAL_PRESETS in packages/shared/src/api/finance.ts).
 * Every picture sits on a 120 x 80 grid, ground line at y = 70, and has up to three layers:
 * - `body`: closed shapes, filled, one path each (fill-rule evenodd inside a path, so rings
 *   and tyres have holes; separate paths so overlapping parts never cancel out),
 * - `line`: strokes in the colour of the body (bicycle frame, fork, tail),
 * - `detail`: thin cut lines drawn in the surface colour (windows, rims, ribbon).
 * Plain paths only: no gradients, no shadows, no text.
 */

export const goalPictureNames = [
  'motorrad',
  'auto',
  'fahrrad',
  'reise',
  'haus',
  'laptop',
  'konsole',
  'kamera',
  'notgroschen',
  'geschenk',
  'ring',
  'sparschwein',
] as const;

export type GoalPicture = (typeof goalPictureNames)[number];

export interface GoalPicturePaths {
  body: readonly string[];
  line?: string;
  detail?: string;
}

/** Full circle as a path (two arcs), so it can share one `d` with other shapes. */
function circle(cx: number, cy: number, r: number): string {
  return `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0Z`;
}

export const GOAL_PICTURES: Record<GoalPicture, GoalPicturePaths> = {
  motorrad: {
    body: [
      circle(27, 56, 14),
      circle(95, 56, 14),
      // Seat, tank and engine in one piece, rear fender over the back wheel.
      'M15 43 L24 38 L38 36 L55 36 Q58 30 64 28 L78 27 Q83 27 85 31 L83 38 L76 42 L72 55 L50 56 L42 45 L30 44 Z',
      // Fork, handlebar and headlight.
      'M81 27 L85 25 L97 54 L93 56 Z',
      'M76 20 L87 17 L89 21 L80 24 Z',
      circle(90, 33, 3.5),
    ],
    line: 'M44 52 L28 56',
    detail: [
      circle(27, 56, 8),
      circle(95, 56, 8),
      circle(27, 56, 2),
      circle(95, 56, 2),
      'M54 44 H70 M53 48 H69 M38 36 L55 36',
    ].join(' '),
  },
  auto: {
    body: [
      'M8 58 L9 48 Q10 43 17 42 L34 39 L47 27 Q51 24 58 24 L79 24 Q85 24 89 28 L99 38 L108 40 Q113 42 113 48 L113 58 Z',
      circle(32, 58, 10),
      circle(91, 58, 10),
    ],
    detail: [
      'M41 38 L51 29 Q53 28 56 28 L64 28 L64 38 Z',
      'M69 28 L79 28 Q82 28 85 31 L91 38 L69 38 Z',
      'M66 42 V54 M104 44 H110 M10 49 H16',
      circle(32, 58, 4),
      circle(91, 58, 4),
    ].join(' '),
  },
  fahrrad: {
    body: [
      circle(25, 52, 17) + circle(25, 52, 13),
      circle(95, 52, 17) + circle(95, 52, 13),
      circle(52, 52, 3.5),
    ],
    line: 'M25 52 L52 52 L42 26 Z M52 52 L76 30 L43 30 M73 22 L95 52 M36 24 H48 M68 21 L76 19 L80 25',
    detail: [circle(25, 52, 2), circle(95, 52, 2)].join(' '),
  },
  reise: {
    body: [
      // Fuselage, wings and tail of a plane.
      'M10 44 Q10 38 18 38 L96 38 Q109 38 114 44 Q109 50 96 50 L18 50 Q10 50 10 44 Z',
      'M50 46 L67 46 L45 72 L36 72 Z',
      'M53 38 L63 38 L49 20 L42 20 Z',
      'M13 39 L23 39 L17 22 L10 22 Z',
    ],
    detail:
      'M30 43 H33 M38 43 H41 M46 43 H49 M54 43 H57 M62 43 H65 M70 43 H73 M78 43 H81 M100 41 L107 43',
  },
  haus: {
    body: ['M76 22 L76 13 L85 13 L85 28 Z', 'M18 40 L60 11 L102 40 L93 40 L93 70 L27 70 L27 40 Z'],
    detail: 'M52 70 V53 H68 V70 M35 47 H47 V59 H35 Z M73 47 H85 V59 H73 Z M60 26 V34',
  },
  laptop: {
    body: ['M27 13 H93 Q96 13 96 16 V57 H24 V16 Q24 13 27 13 Z', 'M12 59 H108 L103 68 H17 Z'],
    detail: 'M30 19 H90 V52 H30 Z M51 62 H69',
  },
  konsole: {
    body: [
      'M31 28 Q37 23 47 25 L73 25 Q83 23 89 28 Q101 41 104 58 Q105 68 97 68 Q91 68 85 60 L78 51 L42 51 L35 60 Q29 68 23 68 Q15 68 16 58 Q19 41 31 28 Z',
    ],
    detail: [
      'M38 33 V45 M32 39 H44',
      circle(81, 34, 2.5),
      circle(88, 40, 2.5),
      circle(74, 40, 2.5),
      circle(81, 46, 2.5),
      'M54 36 H58 M62 36 H66',
    ].join(' '),
  },
  kamera: {
    body: [
      'M14 28 H35 L41 19 H79 L85 28 H106 Q110 28 110 32 V64 Q110 68 106 68 H14 Q10 68 10 64 V32 Q10 28 14 28 Z',
    ],
    detail: [circle(60, 47, 15), circle(60, 47, 8), 'M89 34 H99 V39 H89 Z M18 34 H28'].join(' '),
  },
  notgroschen: {
    // A safe: the emergency fund.
    body: [
      'M26 12 H94 Q98 12 98 16 V62 Q98 66 94 66 H26 Q22 66 22 62 V16 Q22 12 26 12 Z',
      'M30 66 H40 V71 H30 Z M80 66 H90 V71 H80 Z',
    ],
    detail: [
      'M30 20 H90 V58 H30 Z',
      circle(60, 39, 10),
      circle(60, 39, 3),
      'M60 29 V32 M60 46 V49 M50 39 H53 M67 39 H70 M84 32 V46',
    ].join(' '),
  },
  geschenk: {
    body: [
      'M24 36 H96 V70 H24 Z',
      'M19 26 H101 V36 H19 Z',
      'M60 26 Q47 9 39 15 Q33 22 44 26 Z',
      'M60 26 Q73 9 81 15 Q87 22 76 26 Z',
    ],
    detail: 'M55 26 V70 M65 26 V70 M24 36 H96',
  },
  ring: {
    body: [circle(60, 52, 21) + circle(60, 52, 15), 'M47 25 L53 17 L67 17 L73 25 L60 37 Z'],
    detail: 'M47 25 H73 M55 17 L60 25 L65 17 M53 25 L60 37 L67 25',
  },
  sparschwein: {
    body: [
      'M57 23 L63 12 L70 25 Z',
      'M24 45 Q24 25 52 23 Q72 21 84 31 L93 28 L91 38 Q99 40 99 49 Q99 57 89 60 L87 69 L78 69 L76 63 Q63 66 49 64 L47 69 L38 69 L36 60 Q24 55 24 45 Z',
    ],
    line: 'M25 42 Q16 41 18 34 Q21 30 22 36',
    detail: ['M48 30 H62', circle(83, 40, 1.5), 'M93 46 V52'].join(' '),
  },
};
