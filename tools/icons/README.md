# Icon generator

`generate_icons.py` draws the app icon in code and writes every file the desktop
packages and the web page need. Each size is drawn separately. At 32 px and below
it uses a simplified drawing with heavier strokes, so the icon stays readable.

## Requirements

Python 3.10+ and Pillow 10.1+:

```bash
python3 -m pip install "pillow>=10.1"
```

This is a developer tool. The app and its users never need it.

## Usage

Run from the repository root:

```bash
# 1. Compare all shapes and palettes (writes to build/icon-atlas/, which git ignores)
python3 tools/icons/generate_icons.py atlas

# 2. Write the full set (this pair is the app icon) (default: src-tauri/icons/)
python3 tools/icons/generate_icons.py build --variant box --palette graphite

# 3. Check an existing set (exit code 1 if a file is missing or wrong)
python3 tools/icons/generate_icons.py check --dir src-tauri/icons
```

`build` runs `check` when it finishes. Commit the generated files, so that
building the app does not need Python.

## Shapes and palettes

Every shape works with every palette.

| Shape | Idea |
|-------|------|
| A. `box` | A checkbox with a tall left side becomes the letter b |
| B. `rows` | Two task rows stacked into a capital B |
| C. `ring` | Letter b whose bowl is a progress ring |
| D. `cut` | Solid b with a check cut through the bowl |
| E. `cyrillic` | The checkbox idea as a Cyrillic letter |

Palettes: `cobalt`, `emerald`, `graphite`, `snow`, `sun`, `midnight`.

## Output

| Files | Sizes (px) | Used by |
|-------|------------|---------|
| `icon.icns` | 16 to 1024, including @2x | macOS app and `.dmg` |
| `icon.ico` | 16, 24, 32, 48, 64, 256 | Windows `.exe` and installers |
| `32x32.png`, `64x64.png`, `128x128.png`, `128x128@2x.png`, `icon.png` | 32, 64, 128, 256, 512 | Tauri bundler, Linux packages |
| `Square*Logo.png`, `StoreLogo.png` | 30 to 310 | Windows Store / MSIX |
| `linux/hicolor/<N>x<N>/apps/personal-backlog.png` | 16 to 512 | Linux icon theme |
| `web/favicon.ico`, `web/*.png` | 16 to 512 | Browser version |

Mobile icons are not generated because there is no mobile app.

## Platform differences

- **macOS:** the icon body is 824/1024 of the canvas with a soft shadow, as in
  Apple's icon grid. All other platforms use the full canvas.
- **ICNS:** the 16 and 32 px layers are raw ARGB with premultiplied color. The
  others are PNG.
- **ICO:** only the 256 px layer is PNG. Smaller layers are BMP, which older
  tools expect. The 32 px layer comes first because Tauri uses it in dev mode.

## Changing or adding a shape or palette

Drawings use a 1000 x 1000 coordinate space, whatever the output size.

- **Shape:** write a `draw_<name>(c)` function and add it to `VARIANTS`. Its
  docstring is the caption in the atlas. Handle `c.small`, which is true at 32 px
  and below, and use only `c.fg` and `c.accent` as colors.
- **Palette:** add a line to `PALETTES`: tile top, tile bottom, letter, accent.

Then run `atlas` and check the 16 px icons.
