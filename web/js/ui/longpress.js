// Touch long-press that opens a menu. Android also fires `contextmenu` for the same
// press, so both paths go through one handler that ignores the echo.

export function contextTrigger(el, open) {
  let timer = null;
  // Set only by the touch path: the echo to ignore is Android's, never a second right click.
  let pressedAt = 0;
  let swallowClick = false;
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    clearTimeout(timer);
    if (Date.now() - pressedAt < 800) return;
    // Keyboard-invoked menus report no position.
    if (!e.clientX && !e.clientY) {
      const box = (e.target instanceof Element ? e.target : el).getBoundingClientRect();
      open(box.left + 8, box.bottom, e);
      return;
    }
    open(e.clientX, e.clientY, e);
  });
  el.addEventListener('pointerdown', (e) => {
    swallowClick = false;
    if (e.pointerType === 'mouse' || e.button !== 0) return;
    const { clientX: x, clientY: y } = e;
    const cancel = () => {
      clearTimeout(timer);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', cancel);
      window.removeEventListener('pointercancel', cancel);
    };
    const move = (ev) => { if (Math.hypot(ev.clientX - x, ev.clientY - y) > 8) cancel(); };
    timer = setTimeout(() => { cancel(); swallowClick = true; pressedAt = Date.now(); open(x, y + 12, e); }, 500);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', cancel);
    window.addEventListener('pointercancel', cancel);
  });
  el.addEventListener('click', (e) => {
    if (!swallowClick) return;
    swallowClick = false;
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);
}
