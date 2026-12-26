import { screen } from '../screen.js';

export function draw() {
  const signOut = document.createElement('button');
  signOut.textContent = 'Sign out';
  return screen('Settings', signOut);
}
