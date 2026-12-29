# Voice dictation

A microphone button to speak a prompt instead of typing it. It is in two places:

| Where | What confirming does |
|---|---|
| The message box of the [chat view](chat.md) | Puts the text into the message box. It is sent when you press Send, as typed text is |
| The on-screen key bar over a terminal (touch screens; the microphone key) | Types the text into the terminal as a paste, without Enter. The line waits for you there |

Pressing the button opens a box and starts listening. Words appear while you speak; a phrase the recognizer has settled on moves into the text field, which you can edit. **Pause** stops listening and **Listen** continues. **Cancel** or `Esc` discards everything. Only the confirm button (or `Ctrl`+`Enter` in the text field) hands the text over, and even then nothing is submitted to the agent: that stays a separate step.

## Where the audio goes

ghostdev does not record, store or transmit audio. There is no route on its server that takes audio, and the page never asks for the microphone stream itself (`getUserMedia`): it only uses the browser's speech recognizer, the [Web Speech API](https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition), and receives text from it.

**What the browser does with the audio is the browser's business, and it is often not local.** Chrome, Edge and most Chromium browsers send the audio to their vendor's speech service; Safari uses Apple's dictation, which may run on the device or on Apple's servers depending on the system's settings. Read your browser's documentation before dictating anything confidential. If that is not acceptable, do not use the button: nothing happens until it is pressed, and the browser asks for the microphone permission the first time.

The recognized text reaches ghostdev's server only as any typed text does, after you confirm it and send it.

## Browsers

The button is shown only when the browser has `SpeechRecognition` or `webkitSpeechRecognition`. Firefox has neither by default, so it shows no button. A browser may have the interface and still refuse to start (no microphone, permission denied, no speech service, a page that is not served over https or from `localhost`): the box then says why.

## Language

Recognition needs a language. By default it is the interface language, in the variant your browser is set to when it has one (a Spanish interface in a browser set to `es-MX` asks for `es-MX`), otherwise `en-US`, `es-ES`, `pt-BR` or `fr-FR`. The selector in the box offers English (US, UK), Spanish (Spain, Mexico, US), Portuguese (Brazil, Portugal) and French (France, Canada); the choice is kept in the browser (`localStorage`, `ghost.dev.dictation.lang`). Which languages actually work depends on the browser's speech service.

## Code

| File | |
|---|---|
| `web/js/dictation/model.js` | No DOM: finds the recognizer, picks the language, runs one listening session and hands over each settled phrase once |
| `web/js/dictation/index.js` | The button, the key, and the review box |
| `web/js/dictation/i18n.js` | Strings in the four languages |
| `web/js/dictation/test/model.test.js` | The model against a stand-in recognizer: `cd web/js/dictation && node --test` |

How it was looked at in a browser: [qa/dictation.md](qa/dictation.md).
