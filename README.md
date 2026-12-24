# Fortune's Weave growth tool

A single-page tool for Fire Emblem: Fortune's Weave that reads your save
files and shows, for each unit:

- **Forecast:** the exact future level-ups, from the unit's saved growth seed
  and the class path you plan. Hidden until you turn on "Show future
  level-ups". Each stat cell can show the stat, its gain,
  its roll and its growth rate.
- **Past level-ups:** the earlier level-ups, replayed from older saves on the
  same timeline.
- **Luck:** how the unit's stats compare with every outcome its path could
  have produced, per stat and overall, as a percentile.
- **Exports:** the history, and the forecast when shown, as an FE Forge Growth Mapper file, or
  a link to the Fortune's Weave Encyclopedia growth calculator.

It uses the game's own level-up rules: rerolls for the minimum number of
gains per level, the growth-weighted top-up, class minimums on exams, mount
growth by bond level, and the growth used for units that join partway
through the game. Other calculators approximate or leave out some of these,
so the same unit tends to look luckier there.

## Use

Open https://azkore.github.io/fefw-growth-tool/growth-tool.html, or download
`growth-tool.html` and open it from disk, in Chrome or Edge. Nothing is
installed and your saves are read in the browser, never uploaded. Choose a save slot folder, or a folder of
many slots; the tool reads `Auto`, `Chapter_*` and `Route_*` files and uses
every save it finds to work out each unit's history.

Class path edits and settings are kept in the browser's local storage.

## Build

`growth-tool.html` is generated; the source is `app.js`, `build_page.py`,
`build_data.py` and `turam-data.js`.

```
pip install zstandard
python build_data.py <game dir containing romfs/>   # writes growth-data.json
python build_page.py <fzstd>/umd/index.js           # writes growth-tool.html
```

`build_data.py` extracts the numbers the tool needs (characters, classes,
mounts, growth tables, names) from the game's RomFS. `build_page.py` inlines
that data, `app.js` and the [fzstd](https://github.com/101arrowz/fzstd)
decoder (npm package `fzstd`, 0.1.1) into one HTML file.

## Credits

- [Growth Seed on fireemblem.top](https://fireemblem.top/en/growth-seed) for
  the idea of seed-based level-up forecasts; its forecasts were the first
  reference the roll engine was checked against.
- [FE Forge](https://feforge.app/): the luck view and the roll view take
  after its Projected Stats and seed map. Its class minimum and mount tables
  were a cross-check, and the export targets its Growth Mapper.
- [Fortune's Weave Encyclopedia](https://fire-emblem-fortunes-weave.turam.dev/)
  by Turam: the overall assessment follows its growth calculator.
  `turam-data.js` holds its recruitment presets, class and character modifiers
  and mount IDs, copied from the site so the generated links open correctly.
- The community decompilation
  [fefw](https://code.vexcited.com/decompile/fefw), which made it possible to
  port the game's level-up, recruitment and exam code.
- [fefw-editor](https://github.com/Antiadvocate/fefw-editor) by
  Antiadvocate, for the save format.
- [fzstd](https://github.com/101arrowz/fzstd) by Arjun Barrett (MIT,
  `fzstd-LICENSE`), embedded in the page to read compressed save sections.

This is an unofficial fan project, not affiliated with Nintendo.
`growth-data.json` contains numbers and names extracted from the game.

## License

GPL-3.0-or-later, see `LICENSE`. The embedded fzstd decoder is MIT.
