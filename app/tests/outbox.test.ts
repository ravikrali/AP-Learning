import { expect, it } from 'vitest'
import initSqlJs, { type SqlValue } from 'sql.js'
import { findLesson } from '../src/content'
import { __testing, type LocalDB } from '../src/lib/db'
import { completeLesson, getNote, getSetting, isBookmarked, saveCardIndex, saveNote, setBookmark, setSetting } from '../src/lib/progress'

/** The app's own save functions over a real database, with nothing uploaded in between (as when offline). */
async function offline() {
  const SQL = await initSqlJs()
  const raw = new SQL.Database()
  __testing.prepareSchema(raw)
  const all = (sql: string, params: SqlValue[] = []) => {
    const st = raw.prepare(sql)
    st.bind(params)
    const rows: Record<string, SqlValue>[] = []
    while (st.step()) rows.push(st.getAsObject())
    st.free()
    return rows
  }
  const run = (sql: string, params: SqlValue[] = []) => void raw.run(sql, params)
  const tx = (fn: () => void) => {
    raw.exec('BEGIN')
    try {
      fn()
      raw.exec('COMMIT')
    } catch (e) {
      raw.exec('ROLLBACK')
      throw e
    }
  }
  const db = { all, get: (sql: string, p: SqlValue[] = []) => all(sql, p)[0], run, exec: run, tx } as unknown as LocalDB
  const waiting = (key: string) => all('SELECT data FROM sync_outbox WHERE key = ?', [key]).map((r) => JSON.parse(String(r.data)))
  return { db, waiting }
}

it('keeps saving a lesson while its earlier progress waits to upload', async () => {
  const { db, waiting } = await offline()
  const { lesson } = findLesson('chem-1.1')!
  for (const card of [1, 2, 3]) saveCardIndex(db, lesson.id, card)
  expect(db.get('SELECT card_index FROM lesson_progress')).toEqual({ card_index: 3 })
  expect(waiting(`lesson:${lesson.id}`)).toMatchObject([{ status: 'started', card_index: 3 }])
  completeLesson(db, lesson, 2, 3)
  expect(db.get('SELECT status, check_correct FROM lesson_progress')).toEqual({ status: 'done', check_correct: 2 })
  expect(waiting(`lesson:${lesson.id}`)).toMatchObject([{ status: 'done', check_correct: 2 }])
  expect(db.all('SELECT 1 FROM cards')).toHaveLength(lesson.flashcards.length)
})

it('keeps the newest note, bookmark and setting while earlier ones wait to upload', async () => {
  const { db, waiting } = await offline()
  for (const body of ['mol', 'moles', 'moles!']) saveNote(db, 'chem-1.1', body)
  expect(getNote(db, 'chem-1.1')).toBe('moles!')
  expect(waiting('note:chem-1.1')).toMatchObject([{ body: 'moles!' }])
  saveNote(db, 'chem-1.1', '')
  expect(waiting('note:chem-1.1')).toMatchObject([{ body: '' }])
  for (const on of [true, false, true]) setBookmark(db, 'chem-1.1', on)
  expect(isBookmarked(db, 'chem-1.1')).toBe(true)
  expect(waiting('mark:chem-1.1')).toMatchObject([{ saved: 1 }])
  for (const theme of ['light', 'dark']) setSetting(db, 'theme', theme)
  expect(getSetting(db, 'theme', '')).toBe('dark')
  expect(waiting('set:theme')).toEqual([{ value: 'dark' }])
})
