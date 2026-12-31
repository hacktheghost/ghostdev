// A tick of the phone's motor for a key or a gesture that took. Nothing where the browser has
// no vibration (every iPhone), with the setting off, or for who asked for less motion.
import { settings } from './settings.js';

const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
export const hapticsSupported = () => typeof navigator.vibrate === 'function' && window.matchMedia('(pointer: coarse)').matches;
export const hapticsOn = () => settings.haptics !== false && !reduced.matches;

export function tick(ms = 8) {
  if (hapticsSupported() && hapticsOn()) try { navigator.vibrate(ms); } catch (e) { /* not allowed yet */ }
}
