// Entry point. With the server's own sign-in on and no session, the sign-in screen is all there
// is: the app (main.js) is not even loaded, so nothing asks the server for anything before
// that. Otherwise this is one small question, and then the app starts as it always did.
import { applyI18n } from './i18n/index.js';
import { gate } from './app/auth.js';

applyI18n();
await gate();
await import('./main.js');
