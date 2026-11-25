let shadow;

export function uiLayer() {
  if (!shadow) {
    const host = document.createElement('framegen-ui');
    host.style.setProperty('display', 'contents', 'important');
    shadow = host.attachShadow({ mode: 'closed' });
    for (const type of ['keydown', 'keypress', 'keyup']) shadow.addEventListener(type, e => e.stopPropagation());
  }
  const parent = document.fullscreenElement || document.body;
  if (parent.tagName !== 'VIDEO' && shadow.host.parentNode !== parent) parent.appendChild(shadow.host);
  return shadow;
}
