import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@hz/ui/styles.css';
import './styles/fonts.css';
import './styles/app.css';
import { App } from './App.js';
import { initAppUpdate } from './lib/appUpdate.js';
import { initTheme } from './lib/theme.js';
import { initLanguage } from './i18n/lang.js';

initTheme();
initLanguage();
initAppUpdate();

function render(): void {
  const root = document.getElementById('root');
  if (!root) throw new Error('#root missing');
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

// The public live demo (docs/DEMO.md) answers the API from a recording; normal builds drop
// this branch and never load the demo code.
if (import.meta.env.VITE_HZ_STATIC_DEMO === '1') {
  import('./demo/static.js')
    .then((m) => m.installStaticDemo())
    .then(render)
    .catch((err: unknown) => {
      console.error(err);
      document.body.textContent = 'The demo could not load its sample data. Please reload.';
    });
} else {
  render();
}
