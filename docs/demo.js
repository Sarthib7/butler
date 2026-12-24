const video = document.querySelector('#examples video');
const choices = document.querySelectorAll('.choices a');
const request = document.querySelector('#request');
const result = document.querySelector('#result');
const fallback = document.querySelector('#fallback');

const audio = document.querySelector('audio');
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
let current = choices[0];
let inView = false;
let autoStart = true;

function playDemo() {
  autoStart = false;
  // Native controls remain available if the browser blocks autoplay.
  video.play().catch(error => {
    if (error.name === 'NotSupportedError') fallback.hidden = false;
  });
}

function showDemo(choice, automatic = false) {
  current = choice;
  current.style.removeProperty('--progress');
  result.setAttribute('aria-live', automatic ? 'off' : 'polite');
  for (const link of choices) {
    if (link === choice) link.setAttribute('aria-current', 'true');
    else link.removeAttribute('aria-current');
  }
  const base = choice.href.replace(/\.mp4$/, '');
  request.textContent = choice.querySelector('span span').textContent;
  result.textContent = choice.dataset.result;
  fallback.hidden = true;
  fallback.href = `${base}.gif`;
  video.setAttribute('aria-label', `${choice.querySelector('strong').textContent} demo`);
  video.poster = `${base}.webp`;
  video.src = choice.href;
  playDemo();
}

// Resume only a video we paused ourselves. A visitor's pause survives scrolling.
function syncVideo() {
  if (inView && !document.hidden && audio.paused) {
    if (autoStart && !reduceMotion.matches) playDemo();
  } else if (!video.paused) {
    autoStart = true;
    video.pause();
  }
}
new IntersectionObserver(([entry]) => {
  inView = entry.intersectionRatio >= .45;
  syncVideo();
}, { threshold: .45 }).observe(video);
document.addEventListener('visibilitychange', syncVideo);
reduceMotion.addEventListener('change', () => {
  if (reduceMotion.matches) video.pause();
  else syncVideo();
});
audio.addEventListener('pause', () => { if (autoStart) syncVideo(); });
video.addEventListener('ended', () => {
  if (inView && !document.hidden && !reduceMotion.matches) {
    showDemo(current.nextElementSibling ?? choices[0], true);
  }
});
video.addEventListener('timeupdate', () => {
  if (video.duration) current.style.setProperty('--progress', video.currentTime / video.duration);
});
video.addEventListener('error', () => { fallback.hidden = false; });
for (const link of choices) {
  link.addEventListener('click', event => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    showDemo(link);
  });
}
for (const link of document.querySelectorAll('[data-demo]')) {
  link.addEventListener('click', () => showDemo(choices[0]));
}

// A fixed audio example, not a microphone or a connection to the Mac app.
const preview = document.querySelector('.preview');
const speaker = document.querySelector('#speaker');
const line = document.querySelector('#line');
const conversation = [
  [0, 'You', line.textContent],
  [2.17, 'Butler', 'Your train leaves at nine fifteen.'],
  [4.74, 'You', 'And where am I sitting?'],
  [6.42, 'Butler', 'Coach B, seat eighteen A.'],
];

function updateVoice() {
  const playing = !audio.paused;
  const [, name, text] = conversation.findLast(([time]) => time <= audio.currentTime);
  preview.classList.toggle('playing', playing);
  preview.setAttribute('aria-label', playing ? 'Stop voice demo' : 'Play voice demo, 9 seconds');
  speaker.textContent = playing ? name : 'Play voice demo · 0:09';
  line.textContent = playing ? text : conversation[0][2];
}

for (const event of ['play', 'pause', 'timeupdate']) audio.addEventListener(event, updateVoice);
preview.addEventListener('click', async () => {
  if (!audio.paused) return audio.pause();
  video.pause();
  audio.currentTime = 0;
  try {
    await audio.play();
  } catch (error) {
    if (error.name === 'AbortError') return;
    updateVoice();
    line.textContent = 'Audio unavailable. Tap to retry.';
  }
});
video.addEventListener('play', () => {
  autoStart = false;
  audio.pause();
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') audio.pause();
});
