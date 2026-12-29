# Ghost, the assistant, looked at in a browser

Checked on 2026-12-29 with headless Chromium, at 1440 and 390 px, against a throwaway stack (private tmux socket, temporary home and state, no agent CLI of the machine found or run).

```sh
scripts/ui-stack.sh --fake-clis --fake-agent --open --demo -- node scripts/ui-assistant-check.mjs --out docs/qa/img/assistant
```

**What stands in for what.** No agent ran. The stack's stand-in `claude` is replaced by the test suite's stand-in agent (`server/test/fake-agent.js`): it reports through Claude Code's hooks and, for this check, keeps a transcript the way Claude Code does, with one fixed answer to every message; a message that begins with `sh:` makes it run that command in Ghost's session, which is how the check has "Ghost" use its `ghostdev assistant` commands. The page's `SpeechRecognition` is replaced by a stand-in that reports a fixed sentence the way a browser does, and `speechSynthesis.speak` by one that records what it was given. "Offline" is forced in the page. **This run shows ghostdev's side: the button, the poses, the panel, what is sent and when. It shows neither an agent answering nor a browser recognizing or speaking.**

The run ended with exit status 0: 62 expectations held (31 per width), with no console error, no uncaught exception and no failed request other than the two the script allows (`tty/ticket` 501: the stack has no terminal host; `chat/steps` 404 before a conversation exists).

| Step | What was seen | 1440 | 390 |
|---|---|---|---|
| The page loads | The button bottom right (on the phone above the key bar), pose `idle`, floating; no badge; `GET /assistant` says nothing was started | [idle](img/assistant-idle-1440.png) | [idle](img/assistant-idle-390.png) |
| Drag the button to the left half | It docks at the left edge and opens nothing; forgetting the position puts it back | | |
| Settings | "Ghost, the assistant": on, the agent, after speaking, read replies aloud, microphone level, the note on where audio goes | [settings](img/assistant-settings-1440.png) | [settings](img/assistant-settings-390.png) |
| Another session asks for an approval | Pose `needs-you`, badge "1" | [needs-you](img/assistant-needs-you-1440.png) | [needs-you](img/assistant-needs-you-390.png) |
| `Alt`+`J` | The panel opens: "1 thing needs you", the waiting session by name with "Go there", the introduction | [panel](img/assistant-panel-waiting-1440.png) | [panel](img/assistant-panel-waiting-390.png) |
| The approval is answered | Badge and list gone, pose `idle` | [intro](img/assistant-panel-intro-1440.png) | [intro](img/assistant-panel-intro-390.png) |
| The connection is reported lost | Pose `offline`, the reason in the panel, no message box | [offline](img/assistant-offline-1440.png) | [offline](img/assistant-offline-390.png) |
| Ghost turned off (panel open) | Pose `asleep`, "Turn Ghost on"; clicking it brings Ghost back. Still nothing started | [asleep](img/assistant-asleep-1440.png) | [asleep](img/assistant-asleep-390.png) |
| `Escape` | The panel closes | [closed](img/assistant-closed-1440.png) | [closed](img/assistant-closed-390.png) |
| Click the button, type "What needs me? busy:3", Enter | Ghost starts on the stand-in agent; pose `thinking` | [thinking](img/assistant-thinking-1440.png) | [thinking](img/assistant-thinking-390.png) |
| The reply arrives | Pose `speaking`, then `idle`; the question and the stand-in's reply are in the panel. Nothing was read aloud | [speaking](img/assistant-speaking-1440.png), [reply](img/assistant-reply-1440.png) | [speaking](img/assistant-speaking-390.png), [reply](img/assistant-reply-390.png) |
| Tap the microphone, one second of "speech" | Pose `listening`; the words as they come. The recognizer was asked for `en-US` | [listening](img/assistant-listening-1440.png) | [listening](img/assistant-listening-390.png) |
| Tap again | "Sending…" with Undo and Send now | [undo](img/assistant-undo-1440.png) | [undo](img/assistant-undo-390.png) |
| Undo | The words are in the message box; nothing was sent | | |
| Speak again, Send now | The words are sent to Ghost, once | | |
| Close the panel, hold the button | Pose `listening` with the panel closed, the words beside the button, "Release to send"; released and undone, the panel opens with the words in the message box | [hold](img/assistant-hold-1440.png) | [hold](img/assistant-hold-390.png) |
| "fail:api" (the stand-in's turn fails) | Pose `error`, "Restart Ghost" | [error](img/assistant-error-1440.png) | [error](img/assistant-error-390.png) |
| Read replies aloud on, another message | The speech stand-in received the reply once, as "Two things need you: api waits for your approval to run npm test, …" (no markdown marks) | | |
| Ghost's session runs `ghostdev assistant start demo` | One more session in the other workspace | | |
| Ghost's session runs `ghostdev assistant kill demo --reason …` | A card "Ghost asks for your permission": end the session of "demo", the reason, what stays; pose `needs-you` | [request](img/assistant-confirm-1440.png) | [request](img/assistant-confirm-390.png) |
| Don't allow | The card goes; no session ended | | |
| The same request, Allow | The card goes; one session of the other workspace ended | | |
| `prefers-reduced-motion: reduce` | No element of the mascot, button, panel or voice box has an animation; nothing of Ghost is animating | [reduced](img/assistant-reduced-1440.png) | [reduced](img/assistant-reduced-390.png) |

On the second width Ghost is already running, so the conversation of the first pass is history there; the counts in the script allow for that.

## Not looked at in a browser

- **A real agent as Ghost**: Claude Code, Antigravity or any other. In particular Claude Code's "do you trust this folder" question in Ghost's new home, whether the agent follows its instructions, how well it answers, and resuming a real conversation after a restart.
- **Real voice**: microphone permission, recognition in any browser, the audio leaving for the browser's speech service, accuracy, languages. Hold-to-talk was driven with synthetic pointer events, not a finger: long-press behaviour of a phone browser (context menus, text selection, haptics) was not seen.
- **Real speech output**: `speechSynthesis` voices, their languages, interruption.
- **The microphone level meter** (`getUserMedia` plus an analyser): headless Chromium has no microphone; only the pulse that follows recognized words was seen.
- **A real phone**: the button over a real on-screen keyboard, safe areas, dragging with a finger, the panel under a notch. The 390 px pass is Chromium's phone emulation.
- The request to **archive** a workspace on screen (the card is the same; the server's side is in `server/test/assistant.test.js`), and a request expiring while its card is shown.
- **A real loss of connection**, Safari, Firefox (where the voice controls are hidden), the desktop shell, and the app behind nginx.
- The motion itself: screenshots are still pictures. That animations run was read from computed styles, not watched.
