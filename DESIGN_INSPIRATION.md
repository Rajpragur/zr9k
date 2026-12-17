# Design inspiration — Cal.com (raj, 17 Dec 2026)

Raj: every symbol/button good SVG, should not feel vibecoded/temporary, production level. Cal.com is inspiration; look at cal.com website, take screenshots/pictures for reference.

## Tokens to adapt (not copy brand)
- Primary #111111, active #242424, ink #111111, body #374151, muted #6b7280, hairline #e5e7eb, canvas #ffffff, surface-soft #f8f9fa, surface-card #f5f5f5, surface-dark #101010, accent #3b82f6 spare, success #10b981, warning #f59e0b, error #ef4444.
- Typography: display geometric sans 600 negative tracking (-0.5 to -2px), Inter body/UI. Cal Sans is licensed, do not use; Inter 600 -0.04em substitute. No extra font download if it hurts speed; system/Inter stack decision must be measured.
- Radius: buttons/inputs 8px, cards 12px, hero/mockup 16px, pills/badges 9999px, avatars/icon buttons full circle.
- Spacing base 4px: 4/8/12/16/24/32/48, section 96px marketing only.
- Buttons: primary near-black, white text, 14px/600, 40px height, 12x20 padding, 8px radius. Secondary white + hairline. Icon circular 36px (keep 44px tap target on mobile chat).
- Cards: light gray feature cards, white product-mockup cards with real product UI fragments, no marketing illustrations.
- Nav pill group: pill wrapper, active white pill subtle shadow.
- Dark surface scarce: footer / featured only on marketing/README surfaces; chat app dark mode must remain usable, adapt tokens for dark theme separately.
- Do: monochrome action layer, generous whitespace, single primary action, real product chrome in cards.
- Don't: accent colors on primary CTAs, radius >16px on cards, heavy shadows/glassmorphism, display weight >600.

## Apply to zr9k
- Consistent SVG icon set: same stroke width, grid, optical sizing for every symbol/button (send, attach, GIF, call, video, reply, pin, delete, back, search, settings, lock/E2E, check/seen, mic, camera, mute, speaker, close).
- Logo unique SVG by Muse only.
- Login, sidebar, chat header, composer, menus, sheets, call overlay, empty/loading/error states all production polish.
- README/repo presentation can use Cal-style light cards + product fragments; app itself keeps fast vanilla, measured.
