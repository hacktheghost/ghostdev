# ghostdev on a phone

The same app, laid out for a narrow touch screen. It is meant for following agents and answering them away from the desk (approvals, questions, a short prompt, a look at a diff), not for a day of typing.

What is written here was checked in desktop Chromium at phone sizes with touch emulation (`scripts/ui-mobile-check.mjs`, below). **None of it has been confirmed on a real device by that check**: the [last section](#only-a-real-phone-can-tell) lists what a person has to try on one.

## What a phone gets

| | |
|---|---|
| Layout | Below 800 px wide, and on a touch screen below 1000 px (a phone on its side, a tablet held upright): the sidebar is a drawer, the side panel (changes, files, search, details, preview) a full-screen sheet, dialogs full-height sheets that scroll inside, the top bar is reduced to menu, workspace name, inbox and a `…` menu with the rest. A tablet on its side keeps the columns of a desktop, with the side panel docked instead of lying over the terminal |
| Touch targets | Controls are at least 40 px in both directions, most 44 px; fields are 16 px so iOS does not zoom when one is focused; nothing readable is under 12 px except count badges |
| Terminal scrolling | A finger drag moves the text by as many lines as the finger travels and a flick keeps going. A round button in the corner returns to the latest output |
| Selecting text | Rest a finger on a word: it is selected (a path or an address whole, also when it is broken at the edge of the screen). Keep dragging, or move the two handles, to take more. **Copy**, **Select all** (what the terminal shows) and **Paste** are in a bar beside it; a tap elsewhere puts it away |
| Key bar | Two rows over the terminal: `Esc` `Tab` `⇧Tab` `Ctrl` `Alt` `^C` `↑` `⏎`, then dictation, keyboard, paste, attach (files, photos or the camera), `/` `←` `↓` `→`. `Ctrl` and `Alt` hold for the next key, from the bar or from the phone's keyboard; tapped twice they lock (underlined) until tapped again. Arrows repeat while held. The keyboard key opens the phone's keyboard on the terminal or puts it away. One row when the screen is at least 640 px wide. Settings → **On-screen key bar** turns it off, **Edit key bar…** chooses and orders the keys (up to 24; arrangements for agents, Vim and tmux), **Vibrate on key bar taps** is there where the browser can vibrate and does nothing for who asked for reduced motion |
| Chat view | `Enter` starts a new line; the **Send** button sends (`Ctrl`+`Enter` with a keyboard attached). Approvals and questions are cards over the message box; on a screen under 500 px high (a phone on its side, a keyboard open) a card is one line until **Review** opens it |
| Keyboard | The app is sized to the visible part of the screen, so the terminal's last lines, the key bar and the message box stay above the keyboard. Opening or closing a drawer, sheet or dialog never opens the keyboard: a tap on a terminal or a field does |
| First run | With no workspace yet the drawer opens by itself once, with what to do first: add a project, install an agent |
| Safe areas | The top bar, the key bar, sheets and the drawer keep clear of the notch and the home indicator (`viewport-fit=cover`, `env(safe-area-inset-*)`) |
| Lost connections | Terminals reconnect by themselves, also when the connection died without a word (a suspended app, another network): it is checked on coming back after more than 10 s, when the network changes, and when what is typed gets no answer for 3 s; without a sign of life within 4 s more it is made again. The check has tmux draw the screen once more; the session is not touched |
| Notifications | [Web Push](push.md), also with the app closed |
| Dictation | The microphone key and button, where the browser can recognize speech: [dictation.md](dictation.md) |

## Installing it as an app

The server must be reached over **HTTPS** (or `localhost`): without it the browser offers no installation, no service worker and no push. See [reverse-proxy.md](reverse-proxy.md).

**Android (Chrome, Edge, Brave):** open ghostdev, then `⋮` → **Add to Home screen** → **Install**. Chrome may also offer "Install app" by itself. Samsung Internet: the menu → **Add page to** → **Home screen**. Firefox: `⋮` → **Add app to Home screen**.

**iPhone and iPad (Safari):** open ghostdev in Safari, press the Share button, then **Add to Home Screen**. From iOS 16.4 other browsers have the same entry in their share sheet. Push notifications work only from the installed app (iOS 16.4 or later), and are turned on inside it: Settings → **Push notifications on this device**.

The installed app opens without the browser's bars. It stores nothing of the app for offline use: it needs the server, and shows a plain page when the server cannot be reached.

## How scrolling a terminal works

The page cannot scroll a terminal the way it scrolls a list: who keeps the history decides what a drag means.

- **tmux with `mouse on`** (ghostdev's own configuration), or any full-screen program that takes the mouse: the drag is sent as mouse-wheel reports. tmux's own bindings scroll five lines for each, whatever the page asks, so `config/tmux.conf` adds bindings for wheel reports with modifiers no wheel is used with:

  | Report | tmux does |
  |---|---|
  | Shift+Alt+wheel, one per line of finger travel | one line of the history (the first one also opens copy mode); an arrow key for a full-screen program without the mouse; nothing for a program that has the mouse |
  | Ctrl+Alt+wheel, one per three lines | a plain wheel report for a program that has the mouse; nothing otherwise |
  | Ctrl+Alt+Shift+wheel down | leaves copy mode (the round button) |

  tmux, not the page, knows which of the first two applies, so the page sends both. The server looks for the bindings in the running tmux and says so in `/api/stats` (`touchScroll`). Without them (an older or an edited `~/.tmux.conf`, a tmux older than 3.2, a tmux server that has not read the new file, the Windows session host) the page sends plain wheel reports, one for every three lines, and tmux scrolls in steps of five.

  While tmux is in copy mode what you type goes to copy mode: scrolling back to the end, or the round button, leaves it.
- **A full-screen program without the mouse** (`less`, `man`): arrow keys, one per line.
- **Otherwise** the terminal's own scrollback, line by line.

### Getting exact scrolling on an existing install

The installer replaces `~/.tmux.conf` only if you never edited it; otherwise it leaves the new version in `~/.tmux.conf.ghostdev-new`. To add only the bindings, and have the running tmux read them (sessions are not touched):

```sh
sed -n '/^# --- A finger on a phone ---/,/^%endif/p' config/tmux.conf >> ~/.tmux.conf
tmux source-file ~/.tmux.conf        # or prefix + r in a terminal
```

## How selecting works

The selection is xterm's own, in the page, although tmux owns the mouse. It works the same in every program and with every terminal backend, sends nothing to the program, does not move other screens that show the same session, does not leave the terminal in copy mode, and can be adjusted before copying, which tmux's own drag (copied on release) cannot. The price is that it reaches only what is on the screen; scroll first to select something older. If new output replaces the selected lines the highlight goes, and Copy still gives what was selected.

## How the phone's keyboard is read

A phone's keyboard edits a text field: it composes words, replaces them (prediction, autocorrection) and inserts whole ones (swiping). On touch screens ghostdev compares xterm's input field before and after every edit and sends the difference as Backspaces and text (`web/js/terminal/soft-input.js`), so each letter arrives as it is typed and the line ends up as the keyboard has it. xterm.js on its own sends a composed word only when it is finished, and a word corrected in place a second time. Where the browser's language is Chinese, Japanese or Korean, composition is left to xterm.js, which waits for the finished text.

## Known limits

- A selection does not go beyond the screen, crosses tmux panes placed side by side, and **Select all** includes tmux's status line.
- A correction by the keyboard of a word typed before an arrow or another special key is not applied to the terminal: only what is new is typed.
- Floating windows mode and split panes are for wide screens. They work by touch, but are not laid out for a phone.
- A phone on its side with its keyboard open leaves the terminal only a few lines.
- The preview of a dev server opens inside a full-screen sheet; its width buttons show a page narrower than a phone as it is.
- The Paste key needs the browser's clipboard permission; where it is refused (or over plain HTTP) it opens a box to paste into by hand.
- ghostdev turns off autocorrect, capitals, spelling and saved-text suggestions for the terminal's input, but cannot switch off a keyboard's predictions.

## Where things are on a phone

- **Settings** (the "more" menu) fill the screen: the list of sections with a search field, then one section with a way back.
- **Side panel**: the open panel shows its name, the others their icon. Those that do not fit are in the "..." menu, which lists all of them by name. No row of tabs scrolls sideways without saying so.
- **Top bar**: the worst of the machine and its host when it is in trouble, and a usage limit once it is reached. The rest is under "more": node status and usage limits.

`scripts/ui-reach-check.mjs` holds these places to it, on phones, tablets and desktops, in the four languages: a control that is cut off, covered, or behind a hidden scrollbar is a failure, and so is Ghost's button lying on one.

## The check

```sh
scripts/ui-stack.sh --ttyd --open --demo --fake-clis --fake-usage --preview -- node scripts/ui-mobile-check.mjs
scripts/ui-stack.sh --auth -- node scripts/ui-mobile-check.mjs        # the sign-in screen
scripts/ui-stack.sh --ttyd --open --demo --fake-clis -- node scripts/ui-touch-check.mjs       # only the terminal by touch
```

It opens every surface (terminal, chat with a pending approval, drawer, dialogs, menus, inbox, settings, agents, side panel tabs, a diff, the restore notice, sign-in) at 360x740, 390x844, 430x932, 844x390, 390x380 (a keyboard open) and three tablet sizes as a touch screen, and fails on: the document wider than the screen; a reachable control under 40x40 px or past the edge of the screen (its header has the short list of exceptions and their reasons); a field under 16 px; text in a control below WCAG AA contrast; a console error, exception or failed request. It takes a screenshot of each. `--size` and `--only` narrow a run; `--out` says where the screenshots go.

With `--ttyd` (real terminals: ttyd over a private tmux with `config/tmux.conf`; needs `ttyd` on the PATH) it goes on with `ui-touch-check.mjs`: pixels dragged against lines tmux scrolled, the flick, the round button, selecting, handles, copying, composed text, a held and a locked Ctrl.

The scroll arithmetic, the selection, the modifiers and the keyboards' event sequences have unit tests: `node --test web/js/terminal/test`. The bindings are tested against a private tmux: `server/test/touch-scroll-tmux.test.js`.

## Only a real phone can tell

The check runs a desktop browser. On a device, try:

- [ ] **Terminal scroll.** A slow drag follows the finger; a flick glides and stops under a finger; the button returns to the end. Under tmux the text stays under the finger, line by line; the button returns to the end and typing goes to the program again. A long flick through a long history does not stutter.
- [ ] **Selecting.** Resting a finger selects the word and ticks (Android); the system's own selection, magnifier or menu does not appear as well; the handles are easy to take; Copy puts the text on the phone's clipboard (over HTTPS, and over plain HTTP); the keyboard neither opens nor closes.
- [ ] **Software keyboard.** A tap on the terminal opens it; scrolling does not; a key of the bar does not close it; the keyboard key opens and closes it. With it open, the prompt line, the key bar and (in the chat) the message box are visible, and nothing jumps when it opens or closes. iOS: the page does not zoom on focusing any field.
- [ ] **Typing.** Letters appear as they are typed; letters, Backspace (also held down, and on an empty line) and Enter arrive once each, also with swipe typing, a tapped suggestion, autocorrection, double space and sliding the cursor on the space bar (Gboard, Samsung, SwiftKey, iOS). `Ctrl` then a letter from the phone's keyboard sends the control character and leaves no letter behind; the same with `Alt`, and with either locked. An accent and an emoji are one character to Backspace. Holding an arrow repeats and stops on release.
- [ ] **Key bar.** The tick is felt, light and not late; an edited bar fits; **Vibrate** off stops it.
- [ ] **Tablet.** Upright: drawer and sheets; on its side: columns, and the side panel beside the terminal. With a keyboard attached, shortcuts and typing work as on a desktop.
- [ ] **Chat box.** Enter makes a new line, Send sends, the box grows and stays above the keyboard.
- [ ] **Safe areas in the installed app.** iPhone with a notch or Dynamic Island, upright and on its side: nothing under the status bar, the notch or the home indicator; the status bar text is readable over the top bar.
- [ ] **Pull and overscroll.** Pulling down at the top of any list, the chat or the terminal never reloads the app or drags the whole page.
- [ ] **Remote access** ([remote-access.md](remote-access.md)), on iOS and Android over mobile data: scanning the code; pairing inside the Home Screen app; typing in a terminal; locking the phone for a minute and for ten, and coming back; changing from Wi-Fi to mobile data; uploading and downloading a file.
- [ ] **Push with the app closed**, and that tapping the notification opens the right session ([push.md](push.md)).
- [ ] **Microphone**: the permission prompt, recognition in your language, and what happens when it is refused ([dictation.md](dictation.md)).
- [ ] **Paste key**: the clipboard permission prompt on Android and the paste bubble on iOS.
- [ ] **Coming back**: after the phone slept or the app was in the background, terminals reconnect and the chat catches up.
- [ ] **Rotation** with a dialog, the drawer or the side panel open.
