// Drag and keyboard resizing for separators. `onMove` receives the pointer position,
// `onStep` a signed number of steps from the arrow keys.

export function resizer(handle, { axis = 'x', onStart, onMove, onEnd, onStep, onReset }) {
  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    handle.classList.add('active');
    // Frames would swallow the pointer events while the cursor passes over them.
    document.body.classList.add('dragging', axis === 'x' ? 'resize-x' : 'resize-y');
    onStart?.(e);
    let frame = 0;
    let last = null;
    const move = (ev) => {
      last = ev;
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; onMove(last); });
    };
    const end = () => {
      handle.removeEventListener('pointermove', move);
      if (frame) { cancelAnimationFrame(frame); frame = 0; onMove(last); }
      handle.classList.remove('active');
      document.body.classList.remove('dragging', 'resize-x', 'resize-y');
      onEnd?.();
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('lostpointercapture', end, { once: true });
  });
  handle.addEventListener('keydown', (e) => {
    const [back, forward] = axis === 'x' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
    if (e.key === back || e.key === forward) {
      e.preventDefault();
      onStep?.((e.key === forward ? 1 : -1) * (e.shiftKey ? 5 : 1));
      onEnd?.();
    } else if (e.key === 'Enter' && onReset) {
      e.preventDefault();
      onReset();
    }
  });
  if (onReset) handle.addEventListener('dblclick', (e) => { e.preventDefault(); onReset(); });
}
