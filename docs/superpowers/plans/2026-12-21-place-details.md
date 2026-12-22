# Place Details Implementation Plan

**Goal:** Show each found place's kind, address, hours, phone and website in the list under the map, on web and desktop.

**Architecture:** An optional `details` on `MapPoint` follows the map's existing path (tool, stored message, frame, page).
Hours are parsed on the page, so the engine sends OpenStreetMap's text as it is.

**Spec:** docs/superpowers/specs/2026-12-21-place-details-design.md

## Tasks

- [x] **1. Data.** `src/interaction/plainline.ts` takes `isPlainLine` and `plainLabel` out of map.ts (no import cycle).
  `src/interaction/placedetails.ts`: `PlaceDetails`, `readPlaceDetails(v)`, `buildPlaceDetails(raw)`, `telLink(phone)`.
  map.ts and events.ts read `details` on points, not on the origin. Tests: map-display, map-validators (corpus).
- [x] **2. Tool.** `places` passes the tags' details and adds the closing line. Tests: location-map.
- [x] **3. Hours.** `web/src/hours.ts`: `parseHours(text)` and `hoursText(text, options)`. Tests: web-hours.
- [x] **4. Page.** `web/src/views/PlaceFacts.tsx`, MapView's rows, CSS, scroll on pin, `turnMaps`. Tests: web-mapview.
- [x] **5. Desktop.** `linkAction` lets out strict `tel:`. Tests: desktop-electron.
- [x] **6. Verify.** `npm run check`, then the page and the desktop app; README and CHANGELOG.

## Review Focus

- Hours past midnight, split shifts, `PH off`, `24/7`: read right, or shown as written.
- Two numbers or two sites in one tag: the first is used.
- `javascript:` or `user@host` websites: never a link.
- A phone with an extension: text, not a link that dials the wrong number.
