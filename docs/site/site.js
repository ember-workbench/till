// Till site: the tabs, and the copy buttons of the guide. With no script, each panel shows below
// the others.
// The arrow keys, Home and End move between the tabs, as the ARIA tabs pattern says.
;(function () {
  function tabs(box) {
    var buttons = Array.prototype.slice.call(box.querySelectorAll('[role="tab"]'))
    function select(button, focus) {
      buttons.forEach(function (b) {
        var on = b === button
        b.setAttribute('aria-selected', String(on))
        b.tabIndex = on ? 0 : -1
        document.getElementById(b.getAttribute('aria-controls')).hidden = !on
      })
      if (focus) button.focus()
    }
    buttons.forEach(function (button, i) {
      button.addEventListener('click', function () {
        select(button)
      })
      button.addEventListener('keydown', function (event) {
        var next = {
          ArrowRight: i + 1,
          ArrowLeft: i - 1,
          Home: 0,
          End: buttons.length - 1,
        }[event.key]
        if (next === undefined) return
        event.preventDefault()
        select(buttons[(next + buttons.length) % buttons.length], true)
      })
    })
    select(box.querySelector('[role="tab"][aria-selected="true"]') || buttons[0])
  }

  // A copy button on each code block of a guide page (BRAND.md section 12).
  function copyButton(pre) {
    var button = document.createElement('button')
    button.type = 'button'
    button.className = 'copy'
    button.textContent = 'Copy'
    button.addEventListener('click', function () {
      navigator.clipboard.writeText(pre.querySelector('code').textContent).then(function () {
        button.textContent = 'Copied'
        setTimeout(function () {
          button.textContent = 'Copy'
        }, 1500)
      })
    })
    pre.append(button)
  }

  document.addEventListener('DOMContentLoaded', function () {
    Array.prototype.forEach.call(document.querySelectorAll('[data-tabs]'), tabs)
    Array.prototype.forEach.call(document.querySelectorAll('.doc pre'), copyButton)
  })
})()
