// @ts-check
/* global document, MutationObserver, requestAnimationFrame, matchMedia */
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// Only the display payload crosses the page bridge. Observe the final layout
// after render or resize, not individual metric changes or cursor positions.
let width = 0;
let ticket = 0;
/** @type {Animation | undefined} */
let fade;
let observing = false;
function observeStrip() {
  const next = document.querySelector('.strip')?.getBoundingClientRect().width;
  if (!next || width === Math.round(next)) return;
  width = Math.round(next);
  ipcRenderer.send('context-bar:width', width, ticket);
}

contextBridge.exposeInMainWorld('contextBar', {
  onDisplay(/** @type {(data:import('./overlay').Payload)=>void} */ render) {
    ipcRenderer.on('context-bar:display', (_, data, id) => {
      if (data === null) {
        fade?.cancel();
        fade = undefined;
        ticket = width = 0;
        document.querySelector('main')?.replaceChildren();
        return;
      }
      if (id) {
        ticket = id;
        width = 0;
      }
      if (!data.card && !observing) {
        const root = document.querySelector('main');
        if (root) {
          new MutationObserver(observeStrip).observe(root, {
            childList: true, subtree: true, attributeFilter: ['class', 'style', 'hidden']
          });
          observing = true;
        }
      }
      render(data);
      if (id) {
        // Only a parked strip receives a ticket. Animate the persistent
        // container so metric updates cannot restart the transition.
        fade?.cancel();
        if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
          fade = document.querySelector('main')?.animate(
            [{ opacity: 0 }, { opacity: 1 }], { duration: 55, easing: 'ease-in-out' }
          );
        }
        requestAnimationFrame(() => requestAnimationFrame(() => {
          if (ticket === id) ipcRenderer.send('context-bar:painted', id);
        }));
      }
    });
  }
});
