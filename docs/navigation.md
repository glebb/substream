# Keyboard and remote navigation

The yellow focus highlight identifies the control Enter activates. Selection, DOM focus, and the rendered item must stay synchronized; movement must not infer layout from computed CSS. LG webOS and Android TV use the shared TV navigation profile. LG retains normal browser pointer handling; Android uses WebView D-pad/OK events and a native Back-to-Escape bridge.

## Home and Live TV

| View | Arrows | Enter | Back / Escape / Samsung Return / LG Back |
| --- | --- | --- | --- |
| Home | Move between Live TV, Video-On-Demand, the local-file action when supported, and Settings | Open selected action | LG invokes platform Back after keyboard dismissal; browser/Tizen stay home; Android routes Back to Escape |
| Live categories/channels | Up/Down one row; Up from first row reaches header; in channels, Left reaches Categories and Right reaches Main menu; in categories, either reaches Main menu | Open category or tune channel | Channels → categories → home |
| Live player | Up/Down previous/next channel; Channel Up/Down next/previous channel in any state; windowed Left/Right moves between controls | Activate focused control | On TV, from the control view: return to the full picture. Otherwise stop playback and return to channels |

The playlist setup form (first start, or Settings → Change playlist URL) is a single Up/Down column: local-file action when supported, address field, Show characters, Save, Cancel when a playlist is already saved, Import settings from USB on Samsung TVs, then Settings. A successful USB import closes the form and Home shows which settings were imported; otherwise the result stays on the form with focus on the import button.

Live playback starts fullscreen with controls hidden. Channel changes stop at list boundaries. Windowed controls include fullscreen, previous/next, retry on error, and Back to channels. Opening the controls focuses Audio, or Retry after a playback error; after an error Back leaves the channel directly. Browser live-buffer controls appear only when a buffer is available. Browser-native fullscreen exit also returns to channels unless the app requested that exit. Live playback does not use the VOD seek/pause key behavior.

On LG, the remote Back key (key code 461) follows the same screen-by-screen routes. At Home, the adapter invokes the platform Back action (`PalmSystem.platformBack` on the packaged runtime); while the system virtual keyboard is visible, the app leaves Back unhandled so the keyboard can close first. Check pointer clicks and wheel scrolling as well as D-pad focus on the physical Magic Remote. Standard play/pause/seek controls remain on screen where a dedicated media key is unavailable.

On Android, the native shell maps Back, Escape and gamepad B to a WebView Escape key event. D-pad and OK use WebView key handling. Remote behavior, on-screen keyboard dismissal and focus restoration still need physical Mi Box verification; see the [Android checklist](verification.md#android-tv--mi-box-s-check).

## VOD browsing

- Category cards use four columns on wide screens, three on TVs at 1400px or below, two on compact screens, and one below 520px. Web title lists use two columns on wide screens and one on compact screens.
- TV category and title lists share a bounded viewport that fills the space below the header and above pagination. Short category lists use larger rows. Title cards retain four columns and their poster size. Up/Down moves one row; held keys are throttled. A fresh Down in the last row opens the next page and a fresh Up in the first row of a later page returns to the previous one (`titleGridPageTurn`), so a long category reads as one list. On the first page a fresh Up reaches Sort; on the last page a fresh Down reaches pagination. Repeated keys at the endpoints stay in the list.
- In desktop and TV profiles, Up from the first title row reaches Sort or Refresh; another Up reaches the previous action, and Right reaches Main menu. Down reverses that path and restores the selected title. Sort stays a navigation control until OK/Enter opens its selector; arrows change the draft option, OK applies it, and Back cancels it. Async list refreshes preserve focus on these controls. A fresh key press works even if the preceding key release was lost.
- In the TV profile, Left/Right moves within the title grid; the pagination buttons remain for pointer users and for the last page. Back restores the prior page, title focus, and list scroll.
- Both desktop and TV expose Favourites, Recent (Continue Watching), Movies, Series and Search. Left/Right on browse tabs changes collection while retaining tab focus. Down enters its first item, search field, or empty-state action.
- Search uses Enter/OK to begin text editing in both desktop and TV profiles. Enter/OK or Back restores the search control; Up/Down leaves editing for the Search tab or Refresh, while Left/Right edits text. Down from the search control or its editor goes straight to the results when there are any, otherwise to Refresh; Right from the search control reaches Refresh, which starts a long catalogue download and is therefore kept out of the Down path. Up from the first result row returns to the search control, then the Search tab and the header. Left/Right moves across the search controls; Right from Refresh reaches Main menu. Results use four columns on wide and medium TV screens, two on compact screens and one below 520px. Search runs against the device catalogue or provider cache without companion pairing.
- Resume in Continue Watching starts playback at the saved position directly, without the details screen or a second confirmation. For a provider series it also loads the episode list in the background so next/previous episode work.
- Continue Watching uses Resume/Remove pairs: Up/Down changes title while retaining the action; Left/Right changes action within that title. Up from the first pair reaches the selected tab.
- The Samsung red key toggles the focused group's favourite state. Browser/touch users have a favourite button. Inside an open group, a favourite button sits to the right of Sort (Right from Sort), so remotes without colour keys can use favourites too.
- A failed import focuses Retry; Up/Down also reach Change playlist and Main menu, and Back returns to Home.

Keep `browseGridColumnCount` and title-grid helpers in `src/app/remote-navigation.ts` aligned with `src/app/app.css`. Focus/scroll helpers must scroll only the bounded TV list rather than moving the header or page.

## VOD player and editing

| Fullscreen state | Arrows | TV OK / Enter | Back |
| --- | --- | --- | --- |
| Controls hidden | Left/Right seek 10 seconds, 60 while held; Up opens the subtitle quick panel; Down reveals controls | Toggle playback; plays the next episode while its end-of-episode prompt is shown | TV: leave playback. Desktop: exit fullscreen |
| Controls visible | Navigate controls | Activate focused control | Hide controls |
| Subtitle quick panel | Up/Down choose a row; Left/Right change its value | Use the highlighted subtitle, toggle, or open the full options | Close the panel |

The subtitle quick panel (`src/app/subtitle-quick-panel.ts`) covers what viewers change while watching: timing in 0.5 s steps, the subtitle in use (tracks in the video, then OpenSubtitles results; browsing does not download, OK does), on/off, text size, and a row that opens the full options. It never takes DOM focus, closes after 8 idle seconds, and playback continues underneath so timing can be judged against speech. With no results yet, OK on the subtitle row starts a search.

Episodes: Channel Up/Down (or media next/previous) play the next/previous episode, continuing across seasons (`src/app/episode-sequence.ts`). In the last 45 seconds an on-screen prompt offers the next episode and OK accepts it; at the end the next episode starts by itself. Choosing an episode in the picker plays it; the picker moves as the two-column grid it shows. On TV, visible controls hide after 6 idle seconds while the video plays.

The main row includes playback, restart, next episode when there is one, fullscreen, subtitles, and Subtitles & more. If previous-session cleanup is blocked, Restart becomes Retry; a new player waits for successful cleanup. The advanced panel holds aspect, subtitle search, size, timing, and information. Back closes that panel first and restores its opener's focus. Dedicated media keys remain available; web Space toggles playback from the video area or fullscreen.

Details and windowed VOD playback use only the header’s previous-view control; action rows do not duplicate it. Down from the header enters the episode selector or playback action on details, and the video area in windowed playback.

Every screen places Main menu at the right of its header, with the previous view immediately to its left when applicable. Up from any browse tab or the first content control reaches that header; Left/Right moves between its actions and Down returns to content. Episode selection uses the same actions inside its dialog. Settings opens on the interface language and lists what every viewer needs first (language, playlist, live countries, subtitle language, OpenSubtitles, TMDb), then the optional companion and relay services, then data removal. Key fields offer Show characters for the text being typed; saved values are never displayed. Action feedback appears in a fixed bar at the bottom of the screen. The companion section follows TMDb. In a supported TV profile its enable checkbox controls the optional app-level companion listener. Settings and episode selection use explicit remote focus. TV editable controls require Enter to begin editing; Back and directional exit paths restore navigation. Browser controls retain native editing. Text editing handles its keys before player shortcuts. Settings confirmations keep focus within their current controls.

## When changing navigation

Use synthetic tests for row/page boundaries, incomplete grids, repeat throttling, paired actions, conditional Settings controls, editing, and focus restoration. Run `npm run check`, then follow the keyboard-only and physical-remote checks in [verification.md](verification.md).
