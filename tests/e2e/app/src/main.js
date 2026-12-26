import { screen } from './screen.js';

const root = document.querySelector('#root');
const routes = {
  '/': () => import('./routes/home.js'),
  '/settings/account': () => import('./routes/account.js'),
  '/capture': () => import('./routes/capture.js'),
};

try {
  const { draw } = await routes[location.pathname]();
  // A running app also has its toasts in #root, and its error screen stands there alone.
  const toasts = document.createElement('section');
  toasts.ariaLabel = 'Notifications';
  root.replaceChildren(toasts, draw());
} catch (error) {
  root.replaceChildren(screen('Something went wrong', error.message));
}
