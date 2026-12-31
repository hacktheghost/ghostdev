# Voice dictation, looked at in a browser

Checked on 2026-12-29 with headless Chromium, at 1440 and 390 px, against a throwaway stack (`scripts/ui-stack.sh --fake-clis`: private tmux socket, temporary state, no agent CLI of the machine).

```sh
scripts/ui-stack.sh --fake-clis --open --demo -- node scripts/ui-dictation-check.mjs --out docs/qa/img/dictation
```

Headless Chromium has no microphone and no speech service. `scripts/ui-dictation-check.mjs` therefore replaces the page's `SpeechRecognition` with a stand-in that reports a fixed sentence the way a browser does (words still being heard, then settled phrases). **What this run shows is ghostdev's side: the button, the review box, and that nothing leaves the box before the confirmation. It does not show any browser recognizing speech.** The script also swaps the stack's stand-in `claude` for one that stays running, so that the chat view has a usable message box.

The run ended with exit status 0: no console error, no uncaught exception, and no failed request other than the chat asking for a conversation the stand-in agent does not have (`chat/steps` 404, allowed in the script).

| Step | What was seen |
|---|---|
| Chat view | A microphone button left of Stop and Send |
| Microphone, then one second of "speech" | The box "Dictate a message": status "Listening…", the settled phrases "make the header sticky and keep the logo on the left" in the text field, the words still being heard ("on phones") below it, Pause, the language selector on "As the interface (en-US)", the note on where audio goes ([1440](img/dictation-chat-1440.png), [390](img/dictation-chat-390.png)). The recognizer was asked for `en-US`. The message box was still empty |
| Insert into message | The box closed; the message box holds "make the header sticky and keep the logo on the left on phones" ([1440](img/dictation-chat-done-1440.png), [390](img/dictation-chat-done-390.png)). The terminal of the session did not contain the text: nothing was sent |
| Key bar over the terminal (390 px) | The microphone is the first key. The box is the same, with "Type into terminal" as the confirm button ([390](img/dictation-keys-390.png)) |
| Cancel | The box closed and the terminal did not contain the text |
| Type into terminal | xterm's `paste()` received "make the header sticky and keep the logo on the left on phones", once |

## Not looked at in a browser

- **Real recognition**, in any browser: microphone permission, the audio leaving for the browser's speech service, accuracy, the languages of the selector. Chrome on Android is known to report results differently from desktop Chrome in continuous mode; that was not seen on a device.
- The text arriving in a real terminal. This stack has no terminal host, so what was checked is the text handed to xterm's own paste, the same call the Paste key makes.
- The error messages (microphone denied, none found, no network, unsupported language): the mapping is covered by `web/js/dictation/test/model.test.js`, the texts were not seen on screen.
- A browser without the Web Speech API (Firefox): that no button appears there follows from the code (`micButton` and `micKey` return nothing) and was not run.
- Safari, real phones, the desktop shell, and the app behind nginx. If a deployment sends a `Permissions-Policy` header that turns the microphone off, the browser refuses and the box says the microphone was not allowed; the nginx template in this repository sends no such header.
