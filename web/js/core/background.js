// Space photos behind the app (NASA releases; see assets/backgrounds/CREDITS.md). The choice is
// an attribute on the root element and CSS maps it to a file, so nothing is downloaded until it
// is picked.
import { onSetting, settings } from './settings.js';

const STSCI = 'NASA, ESA, CSA, STScI';

export const BACKGROUNDS = [
  { id: 'none', name: 'bgNone' },
  { id: 'deep-field-webb', name: 'bgDeepField', credit: STSCI },
  { id: 'carina-webb', name: 'bgCarina', credit: STSCI },
  { id: 'southern-ring-webb', name: 'bgSouthernRing', credit: STSCI },
  { id: 'extreme-deep-field-hubble', name: 'bgHubbleDeep', credit: 'NASA, ESA, G. Illingworth, D. Magee, P. Oesch, R. Bouwens and the HUDF09 Team' },
];

export const currentBackground = () => BACKGROUNDS.find((b) => b.id === settings.background) || BACKGROUNDS[1];

const apply = () => { document.documentElement.dataset.bg = currentBackground().id; };

export function initBackground() {
  apply();
  onSetting('background', apply);
}
