// Fonts shipped with Fukidashi (all SIL Open Font License 1.1). Both hosts
// read this list:
//   - scripts/build.mjs copies `npm` (a path inside node_modules) to dist/fonts/<file>
//   - the extension worker loads dist/fonts/<file> with
//       new FontFace(family, url, { weight, style })
//   - the desktop app registers the node_modules file with Skia
//       GlobalFonts.registerFromPath(file, family)
//
// EVERY FACE HAS ITS OWN FAMILY NAME. Skia does not tell the faces of an
// aliased family apart reliably (the upright and the italic of one family
// came out swapped), and a browser synthesises bold/oblique when the
// requested weight/style is not the declared one. With one face per family,
// and `weight`/`style` below being exactly what render.js asks for, both
// hosts can only ever pick the intended file and never fake a style.
//
// Metrics are fractions of the font size, measured from the files:
//   cap  height of capitals            xh    height of lowercase x
//   asc  tallest lowercase (b, d, l)   desc  depth of descenders (p, g)
//   lhCaps / lhMixed  line height for ALL-CAPS and for mixed-case lettering
//
// CJK output (ja, ko, zh) uses the system fonts; see STACKS in render.js.
// A CJK comic font would add 2-5 MB per language and per weight.
const G = '@fontsource/grandstander/files/grandstander-latin-';
const GM = { cap: 0.656, xh: 0.594, asc: 0.734, desc: 0.234, lhCaps: 1.0, lhMixed: 1.14 };

export const FONTS = [
  // speech: Grandstander SemiBold, a comic-lettering face (plain capital I, tight caps)
  { role: 'dialogue', family: 'FukidashiDialogue', weight: '600', style: 'normal', file: 'grandstander-600.woff2', npm: G + '600-normal.woff2', ...GM },
  // thoughts, asides, narration lying on the artwork
  { role: 'italic', family: 'FukidashiItalic', weight: '600', style: 'italic', file: 'grandstander-600-italic.woff2', npm: G + '600-italic.woff2', ...GM, slant: 0.14 },
  // shouting: ExtraBold Italic of the same design
  { role: 'shout', family: 'FukidashiShout', weight: '800', style: 'italic', file: 'grandstander-800-italic.woff2', npm: G + '800-italic.woff2', ...GM, slant: 0.14 },
  // sound effects and screams drawn over the artwork: Bangers (caps only)
  { role: 'sfx', family: 'FukidashiImpact', weight: '400', style: 'normal', file: 'bangers-400.woff2', npm: '@fontsource/bangers/files/bangers-latin-400-normal.woff2', cap: 0.75, xh: 0.734, asc: 0.75, desc: 0.03, lhCaps: 1.08, lhMixed: 1.08, slant: 0.1 },
];

export const FONT_LICENSES = [
  { name: 'Grandstander', license: 'OFL-1.1', npm: '@fontsource/grandstander/LICENSE', file: 'LICENSE-Grandstander.txt' },
  { name: 'Bangers', license: 'OFL-1.1', npm: '@fontsource/bangers/LICENSE', file: 'LICENSE-Bangers.txt' },
];
