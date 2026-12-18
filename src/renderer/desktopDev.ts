// Avoid restarting a cold navigation while Vite transforms the renderer.
// Loading after the shell also keeps React Refresh's preamble ahead of React.
window.addEventListener('load', () => {
  void import('./main').catch(error => {
    console.error('[Desktop] Failed to load the development renderer', error);
    throw error;
  });
}, { once: true });
