// The course someone picked on the welcome page, kept until they are signed in so the app can
// open it for them. Only for this tab, and used once.

const KEY = 'ap-learning-start-course'

export function rememberStart(course: string | null) {
  try {
    if (course) sessionStorage.setItem(KEY, course)
    else sessionStorage.removeItem(KEY)
  } catch {
    /* private mode: they pick the course after signing in instead */
  }
}

/** The picked course, if there is one. Reading it also forgets it. */
export function takeStart(): string | null {
  try {
    const c = sessionStorage.getItem(KEY)
    sessionStorage.removeItem(KEY)
    return c
  } catch {
    return null
  }
}
