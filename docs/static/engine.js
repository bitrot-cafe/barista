// Docker or Podman: which steps the pages show. Loaded in the head, so the page doesn't flash the other one first.
const root = document.documentElement;
function use(engine) {
  root.dataset.engine = engine;
  for (const b of document.querySelectorAll('.engines button')) b.setAttribute('aria-pressed', b.dataset.engine === engine);
}
let saved = null;
try {
  saved = localStorage.getItem('engine');
} catch {}
use(saved === 'podman' ? 'podman' : 'docker');
document.addEventListener('DOMContentLoaded', () => use(root.dataset.engine));
document.addEventListener('click', (e) => {
  const button = e.target.closest?.('.engines button');
  if (!button) return;
  const top = button.getBoundingClientRect().top;
  use(button.dataset.engine);
  scrollBy(0, button.getBoundingClientRect().top - top); // steps above it changed height: stay where they clicked
  try {
    localStorage.setItem('engine', button.dataset.engine);
  } catch {}
});
