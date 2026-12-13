import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { initializeZoom } from './lib/window-zoom';
import './fonts.css';
import {
  applyPlatformClass,
  STARTUP_FONT_SPECS,
  STARTUP_FONT_WAIT_MS,
  waitForFonts,
} from './lib/fonts';
import { installDesktopControlDropGuard } from './lib/desktop-control-drop-guard';
import { useAppStore } from './store/appStore';

const root = document.getElementById('root');
if (root === null) throw new Error('Renderer root element is missing');

const platform = window.sprintCoder?.windowControls?.platform;
applyPlatformClass(document.documentElement, platform);
const unsubscribeZoom = initializeZoom();
if (unsubscribeZoom) window.addEventListener('pagehide', unsubscribeZoom, { once: true });

// Before anything renders, so no drop can reach an input while a desktop-control run is going.
installDesktopControlDropGuard(
  window,
  window.sprintCoder?.desktopControl?.subscribeActivity,
  (activity) => useAppStore.setState({ desktopControlDropActivity: activity }),
);
window.sprintCoder?.attachments?.subscribeDrop?.((event) => {
  void useAppStore.getState().receiveAttachmentDrop(event);
});

// The faces use `font-display: block`, so text is never drawn in another font first. Waiting for
// them here (briefly) also keeps the first frame from being blank text.
void waitForFonts(document.fonts, STARTUP_FONT_SPECS, STARTUP_FONT_WAIT_MS).then(() => {
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
});
