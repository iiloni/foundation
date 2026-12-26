/** A page of the app. Every route imports this, as does the app itself. */
export function screen(title, ...content) {
  const main = document.createElement('main');
  const heading = document.createElement('h1');
  heading.textContent = title;
  main.append(heading, ...content);
  return main;
}
