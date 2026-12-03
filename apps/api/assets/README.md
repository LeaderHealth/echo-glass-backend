# Server assets

Files the server reads at run time, which `scripts/build-server.mjs` copies into `dist/server/assets/`
next to the bundled server.

- `fonts/Figtree-*.ttf` (Regular, Italic, Medium, SemiBold, Bold, BoldItalic): the static Figtree
  fonts from https://github.com/erikdkennedy/figtree (`fonts/ttf`), licensed under the SIL Open Font
  License 1.1 (`fonts/OFL.txt`). The review card (`src/lib/reviewCard.ts`) draws its words with
  Regular and SemiBold, and an estimate's or invoice's PDF (`src/pdf/render.ts`) with all of them.
- `fonts/noto-sans-vietnamese-*.ttf`: Noto Sans's Vietnamese letters (ễ, ơ, đ) in regular, italic,
  bold and bold italic: Fontsource's Noto Sans `vietnamese` files, turned
  from WOFF into TTF (which Typst reads), licensed under the SIL Open Font License 1.1
  (`fonts/NotoSans-OFL.txt`). The PDF prints a letter Figtree doesn't have with them.
- `photos.wasm`: the server's photo work (`src/lib/photos.ts`), the Rust in `../photos` compiled to
  WebAssembly by `npm run build:photos`, which also writes `licenses/photos-wasm-crates.txt`, the
  crates in it and their licenses (MIT, Apache-2.0, Zlib, 0BSD and IJG). CI builds both again and
  checks they match.
- `licenses/resvg-wasm-LICENSE.txt`: the Mozilla Public License 2.0, under which
  `@resvg/resvg-wasm` 2.6.2 (https://github.com/yisibl/resvg-js) is licensed. Its WebAssembly file is
  copied next to it as `dist/server/assets/resvg.wasm`, unchanged.
