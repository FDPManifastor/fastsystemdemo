import {StrictMode, lazy, Suspense} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { installAnalytics } from './utils/analytics';

// Anonieme bezoekersanalyse (klantenportaal + werkplaats), zie src/utils/analytics.ts.
installAnalytics();

const ProjectMap = lazy(() => import('./components/ProjectMap.tsx'));
const SystemMap = lazy(() => import('./components/SystemMap.tsx'));
const isMap3d = new URLSearchParams(window.location.search).get('view') === '3d';
const DraftUploadPage = lazy(() => import('./components/DraftUploadPage.tsx'));
const isUploadRoute = window.location.pathname.replace(/\/+$/, '') === '/upload';
const isMapRoute = window.location.pathname.replace(/\/+$/, '') === '/map';
const ScanOrderPage = lazy(() => import('./components/ScanOrderPage.tsx'));
const isScanRoute = /^\/scan\/[^/]+\/?$/.test(window.location.pathname);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {isScanRoute ? (
      <Suspense fallback={null}>
        <ScanOrderPage />
      </Suspense>
    ) : isUploadRoute ? (
      <Suspense fallback={null}>
        <DraftUploadPage />
      </Suspense>
    ) : isMapRoute ? (
      <Suspense fallback={null}>
        {isMap3d ? <ProjectMap /> : <SystemMap />}
      </Suspense>
    ) : (
      <App />
    )}
  </StrictMode>,
);
