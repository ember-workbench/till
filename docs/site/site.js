// Till site: the search with no Workbench palette. On ember-workbench.dev, the palette of the
// Workbench (command-palette/boot.js) hears the search controls and the keys. In a local preview
// or on another host, the Scribe palette of this site takes them. It hears Ctrl+K itself.
;(() => {
  const shared = () => document.querySelector('script[src*="command-palette/boot.js"]')
  const typing = el => el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)

  /** Opens the Scribe palette. False when it is not on the page yet. */
  function open() {
    const button = document
      .querySelector('[data-scribe-palette]')
      ?.shadowRoot?.querySelector('button')
    if (!button) return false
    // The site is dark in each scheme, so its palette is too.
    document
      .querySelector('[data-scribe-palette-dialog]')
      ?.shadowRoot?.querySelector('.scribe-standalone')
      ?.classList.add('dark')
    button.click()
    return true
  }

  document.addEventListener('click', event => {
    if (!event.target.closest?.('[data-workbench-search]') || shared()) return
    // A click with a modifier key stays a link.
    if (event.metaKey || event.ctrlKey || event.shiftKey) return
    if (open()) event.preventDefault()
  })
  document.addEventListener('keydown', event => {
    if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return
    if (typing(event.composedPath()[0]) || shared()) return
    if (open()) event.preventDefault()
  })
})()
