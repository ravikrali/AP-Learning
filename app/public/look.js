// Runs before the page is drawn, so the welcome page never flashes the wrong colors.
// Someone already signed in keeps the study app's own theme. The two keys match src/lib/auth.ts and src/lib/theme.ts.
;(function () {
  var html = document.documentElement
  var look = null
  try {
    if (localStorage.getItem('ap-learning-session')) return
    look = localStorage.getItem('ap-learning-look')
  } catch {
    /* storage blocked: use the device's setting */
  }
  var dark = look ? look === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches
  html.classList.add('on-landing')
  html.classList.toggle('lp-light', !dark)
  html.dataset.theme = dark ? 'dark' : 'light'
})()
