export const PREVIEW_SIZE_PATH = '__agent-viewer/height.js';

export const PREVIEW_SIZE_SCRIPT = `(() => {
  if (window.parent === window) return;

  let previousWidth;
  let previousHeight;
  let reportedHeight;
  let frame;

  function reportHeight() {
    frame = undefined;
    const width = window.innerWidth;
    const height = window.innerHeight;
    if (!width || !height) return;

    // Applying a measured height also resizes the page's viewport. Avoid a
    // feedback loop from layouts whose content depends on vh units.
    const heightOnlyResize = previousWidth === width && previousHeight !== height;
    previousWidth = width;
    previousHeight = height;
    if (heightOnlyResize) return;

    const body = document.body;
    const bottom = body.getBoundingClientRect().bottom + window.scrollY;
    const margin = parseFloat(getComputedStyle(body).marginBottom) || 0;
    const rootHeight = document.documentElement.scrollHeight;
    const contentHeight = Math.ceil(Math.max(1, bottom + margin, body.scrollHeight,
      rootHeight > height ? rootHeight : 0));
    if (contentHeight === reportedHeight) return;
    reportedHeight = contentHeight;
    window.parent.postMessage({ type: 'agent-viewer:preview-height', height: contentHeight }, '*');
  }

  function schedule() {
    frame ??= requestAnimationFrame(reportHeight);
  }

  const observer = new ResizeObserver(schedule);
  observer.observe(document.body);
  observer.observe(document.documentElement);
  window.addEventListener('resize', schedule);
  window.addEventListener('load', schedule);
  window.addEventListener('message', (event) => {
    if (event.source !== window.parent || event.data?.type !== 'agent-viewer:measure-preview') return;
    reportedHeight = undefined;
    previousHeight = undefined;
    previousWidth = undefined;
    schedule();
  });
  schedule();
})();`;
