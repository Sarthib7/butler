// Drift along the two crests in voice.webp. The still artwork is the fallback.
const tide = document.querySelector('.tide');
const hero = tide.closest('.hero');
const motionButton = hero.querySelector('.motion');
const voice = hero.querySelector('audio');
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const ctx = tide.getContext('2d');

// Stamp one soft point of light rather than blurring every particle per frame.
const spark = document.createElement('canvas');
spark.width = spark.height = 32;
const brush = spark.getContext('2d');
const glow = brush.createRadialGradient(16, 16, 0, 16, 16, 16);
glow.addColorStop(0, '#fff');
glow.addColorStop(.16, '#bcfaff');
glow.addColorStop(.24, '#7aebff66');
glow.addColorStop(1, '#7aebff00');
brush.fillStyle = glow;
brush.fillRect(0, 0, 32, 32);

let particles, width, height;
new ResizeObserver(() => {
  width = tide.clientWidth;
  height = tide.clientHeight;
  const scale = Math.min(2, devicePixelRatio, 2400 / width);
  tide.width = Math.round(width * scale);
  tide.height = Math.round(height * scale);
  ctx.scale(scale, scale);
  particles = Array.from({ length: Math.min(1000, width * .6) }, (_, i) => ({
    x: Math.random(), phase: Math.random() * Math.PI * 2,
    depth: Math.random(), floating: i % 3 === 0,
  }));
}).observe(tide);

function peak(distance) {
  const x = distance / .16;
  return Math.exp(-x * x);
}

let frame, last = 0, time = 0, energy = 0;
function draw(now) {
  frame = requestAnimationFrame(draw);
  if (!particles || now - last < 1000 / 60 - 1) return;
  const dt = Math.min((now - last) / 1000, .05);
  last = now;
  energy += ((voice.paused ? 0 : 1) - energy) * dt * 4;
  time += dt * (1 + energy * .8);
  ctx.clearRect(0, 0, width, height);
  for (const p of particles) {
    const { phase, depth, floating } = p;
    const speed = floating ? .008 : .04 + .035 * depth;
    const x = (p.x + time * speed) % 1;
    const crest = .8 - .29 * peak(x - .065) - .35 * peak(x - .937);
    const ripple = Math.sin(x * 16 - time * 1.5 + depth * 4);
    const y = floating ? 1 - (depth + time * .028) % 1
      : crest + .17 * depth ** 3 + .025 * ripple + .024 * Math.sin(phase);
    // Leave the headline and controls quiet, even on narrow screens.
    const edge = Math.min(1, Math.abs(x - .5) * 3);
    const shimmer = .56 + .4 * Math.sin(time * 2 + phase);
    ctx.globalAlpha = Math.min(1, edge * shimmer * (floating ? .55 : .88) * (1 + energy));
    const size = 5 + 8 * depth + 3 * energy;
    ctx.drawImage(spark, x * width - size / 2, y * height - size / 2, size, size);
  }
}

let visible = false;
function syncFlow() {
  const running = visible && !document.hidden && !reduced.matches && !hero.classList.contains('paused');
  motionButton.hidden = reduced.matches;
  hero.classList.toggle('running', running);
  cancelAnimationFrame(frame);
  if (running) frame = requestAnimationFrame(draw);
  if (reduced.matches) ctx.clearRect(0, 0, tide.width, tide.height);
}
motionButton.addEventListener('click', () => {
  const paused = hero.classList.toggle('paused');
  motionButton.title = paused ? 'Resume background animation' : 'Pause background animation';
  motionButton.setAttribute('aria-label', motionButton.title);
  syncFlow();
});
new IntersectionObserver(([entry]) => {
  visible = entry.intersectionRatio >= .01;
  syncFlow();
}, { threshold: .01 }).observe(hero);
reduced.addEventListener('change', syncFlow);
document.addEventListener('visibilitychange', syncFlow);
