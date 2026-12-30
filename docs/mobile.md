# ghostdev on a phone

The same app, laid out for a narrow touch screen. It is meant for following agents and answering them away from the desk (approvals, questions, a short prompt, a look at a diff), not for a day of typing.

What is written here was checked in desktop Chromium at phone sizes with touch emulation (`scripts/ui-mobile-check.mjs`, below). **None of it has been confirmed on a real device by that check**: the [last section](#only-a-real-phone-can-tell) lists what a person has to try on one.

## What a phone gets

| | |
|---|---|
| Layout | Below 800 px wide, and on a touch screen up to 960 px wide that is at most 500 px high (a phone on its side): the sidebar is a drawer, the side panel (changes, files, search, details, preview) a full-screen sheet, dialogs full-height sheets that scroll inside, the top bar is reduced to menu, workspace name, inbox and a `…` menu with the rest |
| Touch targets | Controls are at least 40 px in both directions, most 44 px; fields are 16 px so iOS does not zoom when one is focused; nothing readable is under 12 px except count badges |
| Terminal scrolling | A finger drag moves the text by as many lines as the finger travels and a flick keeps going. A round button in the corner returns to the latest output |
| Key bar | Two rows over the terminal: `Esc` `Tab` `⇧Tab` `Ctrl` `^C` `/` `↑` `⏎`, then dictation, keyboard, paste, `-` `|` `←` `↓` `→`. `Ctrl` is sticky for the next key, from the bar or from the phone's keyboard. Arrows repeat while held. The keyboard key opens the phone's keyboard on the terminal or puts it away. One row when the screen is at least 640 px wide. Settings → **On-screen key bar** turns it off |
| Chat view | `Enter` starts a new line; the **Send** button sends (`Ctrl`+`Enter` with a keyboard attached). Approvals and questions are cards over the message box |
| Keyboard | The app is sized to the visible part of the screen, so the terminal's last lines, the key bar and the message box stay above the keyboard |
| Safe areas | The top bar, the key bar, sheets and the drawer keep clear of the notch and the home indicator (`viewport-fit=cover`, `env(safe-area-inset-*)`) |
| Notifications | [Web Push](push.md), also with the app closed |
| Dictation | The microphone key and button, where the browser can recognize speech: [dictation.md](dictation.md) |

## Installing it as an app

The server must be reached over **HTTPS** (or `localhost`): without it the browser offers no installation, no service worker and no push. See [reverse-proxy.md](reverse-proxy.md).

**Android (Chrome, Edge, Brave):** open ghostdev, then `⋮` → **Add to Home screen** → **Install**. Chrome may also offer "Install app" by itself. Samsung Internet: the menu → **Add page to** → **Home screen**. Firefox: `⋮` → **Add app to Home screen**.

**iPhone and iPad (Safari):** open ghostdev in Safari, press the Share button, then **Add to Home Screen**. From iOS 16.4 other browsers have the same entry in their share sheet. Push notifications work only from the installed app (iOS 16.4 or later), and are turned on inside it: Settings → **Push notifications on this device**.

The installed app opens without the browser's bars. It stores nothing of the app for offline use: it needs the server, and shows a plain page when the server cannot be reached.

## How scrolling a terminal works

The page cannot scroll a terminal the way it scrolls a list: who keeps the history decides what a drag means.

- **tmux with `mouse on`** (ghostdev's own configuration), or any full-screen program that takes the mouse: the drag is sent as mouse-wheel reports, one for every three lines of finger travel. tmux enters copy mode on the first and scrolls five lines for each after that, so the text moves a little faster than the finger and in steps of five lines. While tmux is in copy mode what you type goes to copy mode: the round button scrolls back down, which leaves it.
- **A full-screen program without the mouse** (`less`, `man`): arrow keys, one per line.
- **Otherwise** the terminal's own scrollback, line by line.

## Known limits

- Selecting text in a terminal with a finger is not supported: a drag scrolls. Use the Changes panel, the chat view (its messages are ordinary text) or a session's "peek" to copy.
- Under tmux a drag moves in steps of five lines (see above); ghostdev cannot ask tmux for less from the page.
- Floating windows mode and split panes are for wide screens. They work by touch, but are not laid out for a phone.
- A phone on its side with its keyboard open leaves the terminal only a few lines.
- The preview of a dev server opens inside a full-screen sheet; its width buttons show a page narrower than a phone as it is.
- The Paste key needs the browser's clipboard permission; where it is refused (or over plain HTTP) it opens a box to paste into by hand.
- Swipe typing, predictive text and other keyboards' composition go through xterm.js's own handling; ghostdev turns off autocorrect, capitals, spelling and saved-text suggestions for the terminal's input, but cannot switch off a keyboard's predictions.

## The check

```sh
scripts/ui-stack.sh --open --demo --fake-clis --fake-usage --preview -- node scripts/ui-mobile-check.mjs
scripts/ui-stack.sh --auth -- node scripts/ui-mobile-check.mjs        # the sign-in screen
```

It opens every surface (terminal, chat with a pending approval, drawer, dialogs, menus, inbox, settings, agents, side panel tabs, a diff, the restore notice, sign-in) at 360x740, 390x844, 430x932, 844x390 and 390x380 (a keyboard open) as a touch screen, and fails on: the document wider than the screen; a reachable control under 40x40 px or past the edge of the screen (its header has the short list of exceptions and their reasons); a field under 16 px; a console error, exception or failed request. It takes a screenshot of each. `--size` and `--only` narrow a run; `--out` says where the screenshots go.

The scroll arithmetic has unit tests: `node --test web/js/terminal/test`.

## Only a real phone can tell

The check runs a desktop browser. On a device, try:

- [ ] **Terminal scroll.** A slow drag follows the finger; a flick glides and stops under a finger; the button returns to the end. Under tmux: the step of five lines is acceptable, and typing after the button goes to the program again.
- [ ] **Software keyboard.** A tap on the terminal opens it; scrolling does not; a key of the bar does not close it; the keyboard key opens and closes it. With it open, the prompt line, the key bar and (in the chat) the message box are visible, and nothing jumps when it opens or closes. iOS: the page does not zoom on focusing any field.
- [ ] **Typing.** Letters, Backspace and Enter arrive once each, also with swipe typing and with predictive text on (Gboard, Samsung, iOS). `Ctrl` then a letter from the phone's keyboard sends the control character. Holding an arrow repeats and stops on release.
- [ ] **Chat box.** Enter makes a new line, Send sends, the box grows and stays above the keyboard.
- [ ] **Safe areas in the installed app.** iPhone with a notch or Dynamic Island, upright and on its side: nothing under the status bar, the notch or the home indicator; the status bar text is readable over the top bar.
- [ ] **Pull and overscroll.** Pulling down at the top of any list, the chat or the terminal never reloads the app or drags the whole page.
- [ ] **Remote access** ([remote-access.md](remote-access.md)), on iOS and Android over mobile data: scanning the code; pairing inside the Home Screen app; typing in a terminal; locking the phone for a minute and for ten, and coming back; changing from Wi-Fi to mobile data; uploading and downloading a file.
- [ ] **Push with the app closed**, and that tapping the notification opens the right session ([push.md](push.md)).
- [ ] **Microphone**: the permission prompt, recognition in your language, and what happens when it is refused ([dictation.md](dictation.md)).
- [ ] **Paste key**: the clipboard permission prompt on Android and the paste bubble on iOS.
- [ ] **Coming back**: after the phone slept or the app was in the background, terminals reconnect and the chat catches up.
- [ ] **Rotation** with a dialog, the drawer or the side panel open.
