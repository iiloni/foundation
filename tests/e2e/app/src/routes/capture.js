import { screen } from '../screen.js';

/** Takes the address to save from its own fragment, as a bookmarklet passes it. */
export function draw() {
  const url = document.createElement('input');
  url.ariaLabel = 'URL';
  url.value = new URLSearchParams(location.hash.slice(1)).get('url');
  return screen('Capture', url);
}
