// The slice of the background picture a translucent window carries, placed where the desktop
// has that part of it, so windows show the picture and never each other (css/windows.css).
import { h } from '../../core/dom.js';
import { currentBackground } from '../../core/background.js';

export const createWall = () => h('div', { class: 'win-wall', 'aria-hidden': 'true' }, h('div', {}));

// x, y: where the wall's top left corner is on the screen. The picture covers the viewport,
// centred, exactly as the desktop behind the windows draws it.
export function placeWall(wall, x, y) {
  const [width, height] = currentBackground().size || [];
  if (!width) return;
  const scale = Math.max(window.innerWidth / width, window.innerHeight / height);
  const wide = width * scale;
  const tall = height * scale;
  const style = wall.firstChild.style;
  style.width = wide + 'px';
  style.height = tall + 'px';
  style.left = (window.innerWidth - wide) / 2 - x + 'px';
  style.top = (window.innerHeight - tall) / 2 - y + 'px';
}

// While the window is carried along by a transform, its picture stays where it is.
export const shiftWall = (wall, dx, dy) => {
  wall.firstChild.style.transform = dx || dy ? `translate(${-dx}px, ${-dy}px)` : '';
};
