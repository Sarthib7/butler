# Butler Brand & Design System

Butler is a local macOS control plane for computer-use agents. Its visual identity is minimal, calm, and hardware-inspired: dark matte surfaces, high-contrast typography, and one unmistakable cyan accent for live agent state.

## 1. Logo & Mark

Butler uses a minimal geometric bowtie mark: two tapered pearl-white wings flanking a rounded cyan knot inside a dark obsidian squircle.

| Asset | Path | Usage |
| :--- | :--- | :--- |
| macOS app icon | `macos/ButlerHUD/Resources/AppIcon.icns` | Dock, Finder, Applications, DMG |
| Raster hero mark | `docs/assets/butler-icon.png` | README hero, release notes, social previews |
| Vector mark | `docs/assets/butler-mark.svg` | Web docs, dark/light headers, badges |
| Menu bar template | `ButlerBrand.menuBarImage()` in `ButlerBrand.swift` | 18x18pt monochrome macOS status bar template (`isTemplate = true`) |
| In-app window badge | `ButlerBrandBadge` in `ButlerBrand.swift` | Setup and Diagnostics window headers |

### Geometry Rules
- Keep generous clear space around the bowtie: at least 20% of the icon width on all sides.
- Do not add outer rings, text labels, or drop-shadow halos behind the wings.
- Use the monochrome template (`isTemplate = true`) in the macOS menu bar so it adapts to Light and Dark appearances.

## 2. Color Palette

All surfaces use dark obsidian glass (`ButlerGlass`). Color signals system state rather than decoration.

| Token | Hex | SwiftUI / RGBA | Role |
| :--- | :--- | :--- | :--- |
| Obsidian Top | `#1D1F25` | `rgb(0.115, 0.122, 0.145)` | Icon & card top gradient |
| Obsidian Base | `#0C0D11` | `rgb(0.048, 0.052, 0.068)` | Icon & window base surface |
| Pearl White | `#FFFFFF` | `white` | Primary mark & headings |
| Pearl Shadow | `#C7C7C7` | `white(0.78)` | Bowtie wing shading |
| Butler Cyan | `#7AEBFF` | `rgb(0.48, 0.92, 1.0)` | Bowtie knot, active voice, primary action |
| Accent Violet | `#AD96FF` | `rgb(0.68, 0.59, 1.0)` | Secondary focus & provider tags |
| Status Emerald | `#34D399` | `ButlerGlass.emerald` | Connected daemon, granted permission, verified replay |
| Status Amber | `#FBBF24` | `ButlerGlass.amber` | Setup required, T2 confirmation |
| Status Rose | `#FB7185` | `ButlerGlass.rose` | T3 destructive approval, errors, Stop / Take over |

## 3. Surfaces & Components

- **Window chrome**: Transparent titlebar (`.fullSizeContentView`), dark aqua appearance, subtle `1px` top-lit hairline borders (`white` at 24% fading to 3-5%).
- **Corner radii**: macOS squircle ratio (`~22.5%` of width) for icon tiles and badges; `12pt` for recessed panels; `9pt` for input fields; full capsules for status pills.
- **HUD overlays**: Non-activating floating panels (`NSPanel`) with Core Animation screen-edge aura and a faceted cyan pointer with a monospaced action label. Amber means approval, rose means typed confirmation.

## 4. Typography

- **UI**: macOS system sans (`SF Pro`), semibold `24pt` for window titles, regular `12pt` for subtitles and controls.
- **Code, digests, and logs**: macOS system monospace (`SF Mono`), `10-11pt`. Always display T3 approval digests in monospace so users can verify the 8-character prefix accurately.

## 5. Voice & Copy

- Keep copy short, literal, and active.
- State exact actions in approval readbacks (command, target, or path), never vague summaries.
- Use `Take over · Esc` instead of generic cancel labels so users always know the hardware escape hatch.
