import { QueryClientProvider } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { BrowserRouter } from 'react-router';
import { createQueryClient } from './lib/query.js';
import { AppRoutes } from './routes/AppRoutes.js';
import { ApiHandlers } from './shell/StepUp.js';
import { useLang } from './i18n/dict.js';
import { InstanceUiSync } from './lib/appearance.js';

/** '' normally; '/Nookbase' for the static demo on GitHub Pages (Vite `base`). */
const BASENAME = import.meta.env.BASE_URL.replace(/\/$/, '');

export function App(): ReactElement {
  const [queryClient] = useState(createQueryClient);
  // M42: subscribing here re-renders the whole tree on a language switch, so texts read
  // outside useT (nav labels, module names, ui components) follow too.
  useLang();
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter basename={BASENAME}>
        <InstanceUiSync />
        <ApiHandlers />
        <AppRoutes />
      </BrowserRouter>
    </QueryClientProvider>
  );
}
