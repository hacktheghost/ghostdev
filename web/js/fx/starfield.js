// Subtle layered starfield canvas: parallax star depths, slow nebula wash, and rare shooting stars.
// Costs almost nothing: capped DPR, pauses on tab hidden (visibilitychange), off-screen
// (IntersectionObserver), prefers-reduced-motion, effects level !== 'full', or while typing.
import { AMBIENT_PALETTES, shouldAnimateAmbient } from './model.js';

function makeStars(count, seed = 42) {
  let s = seed >>> 0;
  const rand = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
  const out = [];
  for (let i = 0; i < count; i++) {
    const layer = i % 3; // 0 = far, 1 = mid, 2 = near
    out.push({
      x: rand(),
      y: rand(),
      r: layer === 0 ? 0.65 + rand() * 0.5 : layer === 1 ? 0.9 + rand() * 0.7 : 1.2 + rand() * 0.9,
      speed: layer === 0 ? 0.002 : layer === 1 ? 0.0045 : 0.0085,
      phase: rand() * Math.PI * 2,
      twinkle: 0.4 + rand() * 0.8,
      baseAlpha: layer === 0 ? 0.22 + rand() * 0.22 : layer === 1 ? 0.34 + rand() * 0.28 : 0.48 + rand() * 0.32,
      alt: rand() > 0.55,
    });
  }
  return out;
}

/**
 * Mount a lightweight ambient starfield canvas inside `host`.
 * Returns controller: { setLevel(level), setVariant(variant), setReducedMotion(bool), setTyping(bool), destroy() }.
 */
export function createStarfield(host, { level = 'full', variant = 'butter', starCount = 72, seed = 42 } = {}) {
  const canvas = document.createElement('canvas');
  canvas.className = 'fx-starfield';
  canvas.setAttribute('aria-hidden', 'true');
  host.prepend(canvas);

  const ctx = canvas.getContext('2d');
  if (!ctx) return { setLevel() {}, setVariant() {}, setReducedMotion() {}, setTyping() {}, destroy() { canvas.remove(); } };

  const stars = makeStars(starCount, seed);
  let width = 0;
  let height = 0;
  let raf = 0;
  let last = 0;
  let elapsed = 0;
  let inView = true;
  let currentLevel = level;
  let currentVariant = AMBIENT_PALETTES[variant] ? variant : 'butter';
  let reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let typing = false;
  let shoot = null; // { x, y, vx, vy, life, max }
  let nextShootAt = 7 + (seed % 5);

  const resize = () => {
    const rect = host.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width || innerWidth));
    const h = Math.max(1, Math.round(rect.height || innerHeight));
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    if (w === width && h === height) return;
    width = w;
    height = h;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawFrame(0);
  };

  function drawFrame(dt) {
    const pal = AMBIENT_PALETTES[currentVariant] || AMBIENT_PALETTES.butter;
    ctx.clearRect(0, 0, width, height);
    if (currentLevel === 'off') return;

    elapsed += dt;

    // Two slow drifting nebula radial washes
    const nx1 = width * (0.22 + Math.sin(elapsed * 0.04) * 0.06);
    const ny1 = height * (0.28 + Math.cos(elapsed * 0.03) * 0.05);
    const g1 = ctx.createRadialGradient(nx1, ny1, 0, nx1, ny1, Math.max(width, height) * 0.55);
    g1.addColorStop(0, pal.nebulaA);
    g1.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g1;
    ctx.fillRect(0, 0, width, height);

    const nx2 = width * (0.78 + Math.cos(elapsed * 0.035) * 0.06);
    const ny2 = height * (0.72 + Math.sin(elapsed * 0.028) * 0.05);
    const g2 = ctx.createRadialGradient(nx2, ny2, 0, nx2, ny2, Math.max(width, height) * 0.58);
    g2.addColorStop(0, pal.nebulaB);
    g2.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g2;
    ctx.fillRect(0, 0, width, height);

    // Stars (subtle mode uses static alpha with slightly reduced opacity)
    const subtleScale = currentLevel === 'subtle' ? 0.65 : 1;
    for (let i = 0; i < stars.length; i++) {
      const st = stars[i];
      if (dt > 0) {
        st.y -= st.speed * dt;
        if (st.y < -0.02) st.y = 1.02;
      }
      const tw = dt > 0 ? 0.72 + 0.28 * Math.sin(elapsed * st.twinkle + st.phase) : 1;
      ctx.globalAlpha = st.baseAlpha * tw * subtleScale;
      ctx.fillStyle = st.alt ? pal.starAlt : pal.star;
      ctx.beginPath();
      ctx.arc(st.x * width, st.y * height, st.r, 0, Math.PI * 2);
      ctx.fill();
    }

    // Rare shooting star (only in full animated mode)
    if (dt > 0 && currentLevel === 'full') {
      if (!shoot && elapsed >= nextShootAt) {
        shoot = {
          x: width * (0.15 + Math.random() * 0.55),
          y: height * (0.06 + Math.random() * 0.35),
          vx: 260 + Math.random() * 140,
          vy: 110 + Math.random() * 65,
          life: 0,
          max: 0.9,
        };
        nextShootAt = elapsed + 11 + Math.random() * 12;
      }
      if (shoot) {
        shoot.x += shoot.vx * dt;
        shoot.y += shoot.vy * dt;
        shoot.life += dt;
        const p = shoot.life / shoot.max;
        if (p >= 1) {
          shoot = null;
        } else {
          const alpha = Math.sin(p * Math.PI) * 0.55;
          const tail = 56;
          const mag = Math.hypot(shoot.vx, shoot.vy) || 1;
          const tx = shoot.x - (shoot.vx / mag) * tail;
          const ty = shoot.y - (shoot.vy / mag) * tail;
          const grad = ctx.createLinearGradient(shoot.x, shoot.y, tx, ty);
          grad.addColorStop(0, pal.shoot);
          grad.addColorStop(1, 'rgba(255,255,255,0)');
          ctx.globalAlpha = alpha;
          ctx.strokeStyle = grad;
          ctx.lineWidth = 1.4;
          ctx.beginPath();
          ctx.moveTo(shoot.x, shoot.y);
          ctx.lineTo(tx, ty);
          ctx.stroke();
        }
      }
    }
    ctx.globalAlpha = 1;
  }

  function tick(now) {
    raf = 0;
    if (!canRun()) return;
    const dt = last ? Math.min(0.05, (now - last) / 1000) : 0.016;
    last = now;
    drawFrame(dt);
    raf = requestAnimationFrame(tick);
  }

  const canRun = () => inView && shouldAnimateAmbient(currentLevel, {
    hidden: document.hidden,
    reducedMotion,
    typing,
  });

  function sync() {
    if (canRun()) {
      if (!raf) {
        last = 0;
        raf = requestAnimationFrame(tick);
      }
    } else {
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
      shoot = null;
      drawFrame(0);
    }
  }

  const onVis = () => sync();
  document.addEventListener('visibilitychange', onVis);
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(resize) : null;
  if (ro) ro.observe(host);
  else window.addEventListener('resize', resize);

  const io = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver((entries) => {
      inView = entries.some((e) => e.isIntersecting);
      sync();
    }, { threshold: 0 })
    : null;
  if (io) io.observe(canvas);

  resize();
  sync();

  return {
    setLevel(next) { currentLevel = next; sync(); },
    setVariant(next) { currentVariant = AMBIENT_PALETTES[next] ? next : 'butter'; drawFrame(0); },
    setReducedMotion(next) { reducedMotion = !!next; sync(); },
    setTyping(next) { typing = !!next; sync(); },
    triggerShootingStar() {
      if (currentLevel === 'off') return;
      shoot = {
        x: width * 0.2,
        y: height * 0.16,
        vx: 300,
        vy: 120,
        life: 0,
        max: 0.9,
      };
      nextShootAt = elapsed + 14;
      if (!raf && canRun()) sync();
    },
    destroy() {
      if (raf) cancelAnimationFrame(raf);
      document.removeEventListener('visibilitychange', onVis);
      if (ro) ro.disconnect();
      else window.removeEventListener('resize', resize);
      if (io) io.disconnect();
      canvas.remove();
    },
  };
}
